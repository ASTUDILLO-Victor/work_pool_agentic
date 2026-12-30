// Merge requests that get their QA queued without a person asking (QA.txt 5.1 and v1.1 7.2;
// WP-ADR-053). Two ways in, one path after them: the host tells the harness (a webhook), or the
// harness asks the host (polling, for a machine the host cannot reach). Either way the event only
// says which merge request to look at: the harness asks the host for its state and its head, and
// queues QA of exactly that commit. A project takes part only when its profile says so.
import { codeHostFor, mergeRequestBranch, queueQaForMergeRequest, type CodeHostFactory } from './codehost.ts';
import { readGitLabEvent, WebhookRefusal, type InboundEvent } from './codehost/gitlab-webhook.ts';
import type { CodeHostProfile, MergeRequest } from './codehost/types.ts';
import type { Pool } from './db/pool.ts';
import { emit, tx, type Actor } from './events.ts';
import { getProject, type Project } from './projects.ts';
import { cancelPending } from './queue.ts';
import { configuredSecrets, redact, resolveSecrets } from './secrets.ts';

export const INTAKE: Actor = { kind: 'system', id: 'intake' };
const MAX_OUTCOME_CHARS = 500;

export interface IntakeEvent {
  id: number;
  projectId: string;
  provider: string;
  eventId: string;
  kind: string;
  action: string | null;
  mergeRequest: number | null;
  receivedAt: Date;
  status: 'pending' | 'queued' | 'ignored' | 'failed';
  outcome: string | null;
  workItemId: string | null;
  processedAt: Date | null;
}

interface Row {
  id: string;
  project_id: string;
  provider: string;
  event_id: string;
  kind: string;
  action: string | null;
  merge_request: number | null;
  received_at: Date;
  status: IntakeEvent['status'];
  outcome: string | null;
  work_item_id: string | null;
  processed_at: Date | null;
}

const toEvent = (row: Row): IntakeEvent => ({
  id: Number(row.id), projectId: row.project_id, provider: row.provider, eventId: row.event_id, kind: row.kind, action: row.action, mergeRequest: row.merge_request,
  receivedAt: row.received_at, status: row.status, outcome: row.outcome, workItemId: row.work_item_id, processedAt: row.processed_at,
});

/** The change key of the QA of a merge request, as queueQa names it: what a newer head supersedes and a closure cancels. */
export const mergeRequestChangeKey = (projectId: string, iid: number): string => `qa:${projectId}:${mergeRequestBranch(iid)}`;

/**
 * Takes in what a host sent for a project. The answer to someone who cannot prove where they call
 * from is always the same refusal, whether the project exists, takes events or not: it tells nothing.
 * An event already taken in is not taken again.
 */
export async function receiveEvent(db: Pool, provider: string, projectId: string, headers: Record<string, string | string[] | undefined>, body: Buffer, now: Date): Promise<{ event: IntakeEvent; duplicate: boolean }> {
  const refused = new WebhookRefusal(401, 'The event was not accepted.');
  const project = /^[a-z0-9][a-z0-9._-]{1,62}$/.test(projectId) ? await getProject(db, projectId) : null;
  const profile = project?.profile.codeHost;
  const secretName = profile?.intake?.webhookSecret;
  if (!project || !profile || profile.kind !== provider || !secretName) throw refused;
  let secret: string;
  try {
    secret = resolveSecrets([secretName])[secretName]!;
  } catch {
    // The profile names a secret this machine does not have: to the caller it is the same refusal.
    throw refused;
  }
  const inbound: InboundEvent = readGitLabEvent(secret, headers, body, now);
  return tx(db, async (client) => {
    const inserted = await client.query<Row>(
      `INSERT INTO intake_events (project_id, provider, event_id, kind, action, merge_request, received_at, status)
       VALUES ($1, $2, $3, $4, $5, $6, $7, 'pending') ON CONFLICT (project_id, provider, event_id) DO NOTHING RETURNING *`,
      [project.id, provider, inbound.id, inbound.kind, inbound.action, inbound.mergeRequest, now],
    );
    if (inserted.rows[0]) {
      emit(client, { type: 'intake.event_received', actor: INTAKE, occurredAt: now, projectId: project.id, payload: { provider, event: inbound.id, kind: inbound.kind, action: inbound.action, merge_request: inbound.mergeRequest } });
      return { event: toEvent(inserted.rows[0]), duplicate: false };
    }
    const existing = await client.query<Row>('SELECT * FROM intake_events WHERE project_id = $1 AND provider = $2 AND event_id = $3', [project.id, provider, inbound.id]);
    return { event: toEvent(existing.rows[0]!), duplicate: true };
  });
}

interface Outcome {
  status: 'queued' | 'ignored' | 'failed';
  outcome: string;
  workItemId: string | null;
}

/** Why the profile leaves a merge request out, if it does. */
function leftOut(profile: CodeHostProfile, found: Pick<MergeRequest, 'draft' | 'labels'>): string | null {
  const intake = profile.intake;
  if (!intake) return 'the project takes no merge request on its own';
  if (found.draft && intake.drafts !== true) return 'it is a draft';
  if (intake.label && !found.labels.some((label) => label.toLowerCase() === intake.label!.toLowerCase())) return `it does not carry the label "${intake.label}"`;
  return null;
}

/**
 * Looks at one merge request as the host has it now and queues its QA when the profile wants it. The
 * same head is never queued twice; a newer one supersedes what is pending of the older. What the host
 * or the repository refuses to give is a failure that can be tried again; anything else is a reason
 * to leave the merge request alone.
 */
export async function considerMergeRequest(db: Pool, project: Project, iid: number, now: Date, hosts: CodeHostFactory = codeHostFor): Promise<Outcome> {
  const profile = project.profile.codeHost;
  if (!profile?.intake) return { status: 'ignored', outcome: 'the project takes no merge request on its own', workItemId: null };
  try {
    const found = await hosts(profile).mergeRequest(iid);
    if (!found) return { status: 'ignored', outcome: `the host has no merge request !${iid}`, workItemId: null };
    if (found.state !== 'opened') {
      const cancelled = await cancelPending(db, mergeRequestChangeKey(project.id, iid), `merge request !${iid} is ${found.state}`, now, INTAKE);
      return { status: 'ignored', outcome: `merge request !${iid} is ${found.state}${cancelled.length > 0 ? `; cancelled what was pending of it: ${cancelled.join(', ')}` : ''}`, workItemId: null };
    }
    const reason = leftOut(profile, found);
    if (reason) return { status: 'ignored', outcome: `merge request !${iid} was left alone: ${reason}`, workItemId: null };
    const queued = await queueQaForMergeRequest(db, { projectId: project.id, iid, ...(profile.intake.queueClass ? { queueClass: profile.intake.queueClass } : {}) }, now, INTAKE, hosts);
    return queued.created
      ? { status: 'queued', outcome: `queued QA of merge request !${iid} at ${queued.commit.slice(0, 12)}${queued.superseded.length > 0 ? `, superseding ${queued.superseded.join(', ')}` : ''}`, workItemId: queued.id }
      : { status: 'ignored', outcome: `merge request !${iid} at ${queued.commit.slice(0, 12)} already has its QA: ${queued.id}`, workItemId: queued.id };
  } catch (error) {
    const message = redact((error as Error).message, configuredSecrets()).slice(0, MAX_OUTCOME_CHARS);
    // What the request itself gets wrong (a fork, another target branch) will be wrong again: it is not retried.
    return (error as Error).name === 'RequestError' ? { status: 'ignored', outcome: message, workItemId: null } : { status: 'failed', outcome: message, workItemId: null };
  }
}

/** Acts on an event that was taken in. Never throws: what went wrong is written on the event. */
export async function processEvent(db: Pool, id: number, now: Date, hosts: CodeHostFactory = codeHostFor): Promise<IntakeEvent> {
  const { rows } = await db.query<Row>("SELECT * FROM intake_events WHERE id = $1 AND status IN ('pending', 'failed')", [id]);
  const event = rows[0] ? toEvent(rows[0]) : null;
  if (!event) {
    const done = await db.query<Row>('SELECT * FROM intake_events WHERE id = $1', [id]);
    if (!done.rows[0]) throw new Error(`There is no intake event ${id}.`);
    return toEvent(done.rows[0]);
  }
  let result: Outcome;
  try {
    const project = await getProject(db, event.projectId);
    if (!project) result = { status: 'ignored', outcome: `project ${event.projectId} is no longer registered`, workItemId: null };
    else if (event.kind !== 'merge_request' || event.mergeRequest === null) result = { status: 'ignored', outcome: `the harness does not act on ${event.kind} events`, workItemId: null };
    else result = await considerMergeRequest(db, project, event.mergeRequest, now, hosts);
  } catch (error) {
    result = { status: 'failed', outcome: redact((error as Error).message, configuredSecrets()).slice(0, MAX_OUTCOME_CHARS), workItemId: null };
  }
  const updated = await tx(db, async (client) => {
    const saved = await client.query<Row>('UPDATE intake_events SET status = $2, outcome = $3, work_item_id = $4, processed_at = $5 WHERE id = $1 RETURNING *', [id, result.status, result.outcome, result.workItemId, now]);
    emit(client, { type: `intake.${result.status}`, actor: INTAKE, occurredAt: now, projectId: event.projectId, workItemId: result.workItemId, payload: { provider: event.provider, event: event.eventId, merge_request: event.mergeRequest, outcome: result.outcome } });
    return saved.rows[0]!;
  });
  return toEvent(updated);
}

/** Events taken in and not looked at yet, the oldest first: what a receiver that stopped left behind. */
export async function pendingEvents(db: Pool, limit = 50): Promise<number[]> {
  const { rows } = await db.query<{ id: string }>("SELECT id FROM intake_events WHERE status = 'pending' ORDER BY id LIMIT $1", [limit]);
  return rows.map((row) => Number(row.id));
}

export async function recentEvents(db: Pool, options: { projectId?: string; limit?: number } = {}): Promise<IntakeEvent[]> {
  const { rows } = await db.query<Row>('SELECT * FROM intake_events WHERE ($1::text IS NULL OR project_id = $1) ORDER BY id DESC LIMIT $2', [options.projectId ?? null, Math.min(options.limit ?? 30, 200)]);
  return rows.map(toEvent);
}

export interface PollResult {
  projectId: string;
  /** Open merge requests into the base branch, as the host listed them. */
  seen: number;
  queued: Array<{ iid: number; id: string }>;
  /** What was left alone, and why; a merge request whose head already has its QA is not listed. */
  left: Array<{ iid: number; reason: string }>;
  /** Why the host could not be asked, when it could not. */
  problem: string | null;
}

/**
 * Asks the host of a project for its open merge requests and queues QA of the ones the profile wants,
 * as an event would. Only for a project whose profile says `poll: true`. Never throws.
 */
export async function pollProject(db: Pool, project: Project, now: Date, hosts: CodeHostFactory = codeHostFor): Promise<PollResult> {
  const result: PollResult = { projectId: project.id, seen: 0, queued: [], left: [], problem: null };
  const profile = project.profile.codeHost;
  if (!profile?.intake?.poll) return { ...result, problem: 'the profile does not ask for polling (codeHost.intake.poll)' };
  try {
    const open = await hosts(profile).openMergeRequests(project.profile.defaultBranch);
    result.seen = open.length;
    for (const found of open) {
      const reason = leftOut(profile, found) ?? (found.sameProject ? null : 'it comes from another project (a fork)');
      if (reason) {
        result.left.push({ iid: found.iid, reason });
        continue;
      }
      const considered = await considerMergeRequest(db, project, found.iid, now, hosts);
      if (considered.status === 'queued') result.queued.push({ iid: found.iid, id: considered.workItemId! });
      else if (considered.status === 'failed' || considered.workItemId === null) result.left.push({ iid: found.iid, reason: considered.outcome });
    }
  } catch (error) {
    result.problem = redact((error as Error).message, configuredSecrets()).slice(0, MAX_OUTCOME_CHARS);
  }
  await tx(db, async (client) => emit(client, { type: 'intake.polled', actor: INTAKE, occurredAt: now, projectId: project.id, payload: { seen: result.seen, queued: result.queued.map((entry) => entry.iid), left: result.left.length, problem: result.problem } })).catch(() => undefined);
  return result;
}

/** Every project whose profile asks for polling. */
export async function polledProjects(db: Pool): Promise<Project[]> {
  const { rows } = await db.query<{ id: string }>("SELECT id FROM projects WHERE (profile->'codeHost'->'intake'->>'poll')::boolean IS TRUE ORDER BY id");
  const projects: Project[] = [];
  for (const row of rows) {
    const project = await getProject(db, row.id);
    if (project) projects.push(project);
  }
  return projects;
}

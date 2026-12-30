// The harness's own HTTP API (WP-ADR-047; QA.txt v1.1 section 6): what the command line shows and
// does, as JSON, for the web screen and for whatever else a person runs on this machine. GET reads;
// POST does what the person asks (decide an approval, report a deployment, queue work, stop workers)
// through the same functions as the command line. It never trusts where a request comes from:
//   - it listens on the loopback interface only;
//   - every call needs the token of this installation, in the Authorization header;
//   - a Host that is not this machine is refused (a page elsewhere cannot rebind a name to it);
//   - a request sent by another site (Origin) is refused, and no CORS header is ever sent.
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { decideApproval, inbox, StaleApprovalError, staleReason } from '../approvals.ts';
import { mergeRequestOf, queueQaForMergeRequest, type CodeHostFactory } from '../codehost.ts';
import { CodeHostError } from '../codehost/types.ts';
import { REPO_ROOT } from '../config.ts';
import type { Pool } from '../db/pool.ts';
import type { Actor } from '../events.ts';
import { diffText } from '../git.ts';
import { deliveryOf, deploymentAskOf, knowledgeOf, specTaskOf, suiteOverrideOf, ticketOf, type Subject } from '../handlers/followups.ts';
import { entryStaleReason } from '../knowledge.ts';
import { draftFileOf, draftText, readDraftFolder } from '../knowledge/draft.ts';
import { KnowledgeError, targetOf as knowledgeTargetOf } from '../knowledge/types.ts';
import { LeaseStateError, toLease, type Lease } from '../leases.ts';
import { getProject } from '../projects.ts';
import { cancelDeployment, claimDeployment, openDeployments, reportDeployment } from '../qa/deploy-manual.ts';
import { AdmissionError, getWorkItem, listItems, type WorkItem } from '../queue.ts';
import { qaStats } from '../qa/stats.ts';
import { listNamespaces, pendingNamespaces, type DataNamespace } from '../qa/test-data.ts';
import { resourceOverview } from '../recovery.ts';
import { queueClassesOf, DEFAULT_QUEUE_CLASS } from '../queue-classes.ts';
import { changeQueueClass, queueDev, queueQa, RequestError } from '../submit.ts';
import { itemTimings, timingStats } from '../timings.ts';
import { draftStaleReason } from '../tickets.ts';
import { DraftError, readTicketFolder } from '../tracker/draft.ts';
import { TrackerError } from '../tracker/types.ts';
import { UpstreamError } from '../upstream.ts';
import { listWorkers, requestStop, uncoveredRequirements, workerState } from '../workers.ts';

export interface ApiContext {
  db: Pool;
  dataDir: string;
  /** The secret a caller proves it holds. Never logged, never part of a URL. */
  token: string;
  /** Who acts through the API: the person at this machine, named as acting from the web. */
  actor: Actor;
  /** Only show: every action is refused, and the screen offers none (a wall monitor, a preview). */
  readOnly?: boolean;
  /** How the code host of a project is reached (WP-ADR-052). Default: codeHostFor. */
  codeHosts?: CodeHostFactory;
  now: () => Date;
}

export const API_PREFIX = '/api/v1';
/** Below the Windows dynamic range, like the QA ports (WP-ADR-039). */
export const DEFAULT_API_PORT = 45800;
const MAX_PAGE = 200;

class HttpError extends Error {
  readonly status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

const notFound = (what: string): never => {
  throw new HttpError(404, `${what} does not exist.`);
};

const sameToken = (given: string, expected: string): boolean => {
  const a = crypto.createHash('sha256').update(given).digest();
  const b = crypto.createHash('sha256').update(expected).digest();
  return crypto.timingSafeEqual(a, b);
};

/** The hosts a browser on this machine reaches the server by, for the port it listens on. */
const localHosts = (port: number): Set<string> => new Set([`127.0.0.1:${port}`, `localhost:${port}`, `[::1]:${port}`]);

/** Why a request is refused before anything is read; null when it may go on. */
export function refusal(request: { method?: string | undefined; headers: http.IncomingHttpHeaders }, port: number, token: string): { status: number; error: string; allow?: string } | null {
  const hosts = localHosts(port);
  if (!hosts.has(String(request.headers.host ?? '').toLowerCase())) return { status: 403, error: 'This server only answers to this machine by its own address.' };
  const origin = request.headers.origin;
  if (origin !== undefined && !hosts.has(String(origin).toLowerCase().replace(/^http:\/\//, ''))) return { status: 403, error: 'Requests from another site are refused.' };
  if (request.method !== 'GET' && request.method !== 'POST') return { status: 405, error: 'Only GET and POST are supported.', allow: 'GET, POST' };
  const authorization = String(request.headers.authorization ?? '');
  const given = /^Bearer (.+)$/.exec(authorization)?.[1];
  if (!given || !sameToken(given, token)) return { status: 401, error: 'A valid token is required: Authorization: Bearer <token>.' };
  return null;
}

const approvalKind = (item: WorkItem): string => {
  if (item.type !== 'approval') return item.type;
  if (ticketOf(item)) return 'ticket';
  if (knowledgeOf(item)) return 'knowledge';
  if (item.envelope.approves === 'spec') return 'spec';
  if (item.envelope.approves === 'suite') return 'suite';
  if (deliveryOf(item)) return 'delivery';
  return 'change';
};

function itemSummary(item: WorkItem) {
  return {
    id: item.id,
    type: item.type,
    kind: approvalKind(item),
    pool: item.pool,
    priority: `P${item.priority}`,
    queueClass: typeof item.envelope.queue_class === 'string' ? item.envelope.queue_class : null,
    status: item.status,
    verdict: item.verdict,
    projectId: item.projectId,
    parentId: item.parentId,
    branch: item.branch,
    risk: item.risk,
    attempts: item.attempts,
    goal: item.envelope.goal,
    retryAt: item.retryAt ?? null,
    createdAt: item.createdAt,
    updatedAt: item.updatedAt,
  };
}

/** What a person needs to decide on an item, without the whole envelope. */
function itemDetail(item: WorkItem) {
  const subject = (item.envelope.subject ?? null) as Subject | null;
  const ticket = ticketOf(item);
  const knowledge = knowledgeOf(item);
  const mergeRequest = mergeRequestOf(item);
  const delivery = deliveryOf(item);
  const suite = suiteOverrideOf(item);
  const task = specTaskOf(item);
  const ask = deploymentAskOf(item);
  return {
    ...itemSummary(item),
    note: typeof item.envelope.note === 'string' ? item.envelope.note : null,
    requires: item.requires,
    resourceId: item.resourceId,
    subject: subject && { repo: subject.repo, branch: subject.branch, base: subject.base, commit: subject.commit },
    ticket: ticket && { id: ticket.id, subject: ticket.subject, priority: ticket.priority, draft: path.join(ticket.dir, 'draft.md'), draftSha256: ticket.draft_sha256, attachments: ticket.attachments, tracker: ticket.tracker, tests: ticket.tests },
    knowledge: knowledge && { id: knowledge.id, title: knowledge.title, draft: draftFileOf(knowledge.dir, knowledge.target.kind), draftSha256: knowledge.draft_sha256, target: knowledge.target, source: knowledge.source },
    mergeRequest: mergeRequest && { iid: mergeRequest.iid, title: mergeRequest.title, url: mergeRequest.url, headSha: mergeRequest.head_sha },
    delivery: delivery && { branch: delivery.branch, target: delivery.target, base: delivery.base, pushUrl: delivery.push_url, approvalId: delivery.approval_id, commits: delivery.replayed.length },
    suiteChange: suite && { ref: suite.ref, fromRef: suite.from_ref, repo: suite.subject.repo, branch: suite.subject.branch },
    spec: task && { change: task.change, index: task.index + 1, total: task.total },
    deployment: ask && { purpose: ask.purpose, commit: ask.commit, resourceId: ask.resource_id, url: ask.url, qaItem: ask.qa_item, expiresAt: ask.expires_at },
  };
}

const leaseView = (lease: Lease | null) =>
  lease && { leaseId: lease.leaseId, kind: lease.kind, targetId: lease.targetId, status: lease.status, holder: lease.holder, ownerItemId: lease.ownerItemId, acquiredAt: lease.acquiredAt, expiresAt: lease.expiresAt, maxUntil: lease.maxUntil, overdue: lease.overdue, endedAt: lease.endedAt, endReason: lease.endReason };

const pageSize = (url: URL, fallback: number): number => {
  const asked = Number(url.searchParams.get('limit') ?? fallback);
  return Number.isInteger(asked) && asked > 0 ? Math.min(asked, MAX_PAGE) : fallback;
};

async function summary(ctx: ApiContext) {
  const now = ctx.now();
  const byStatus = await ctx.db.query<{ status: string; n: number }>('SELECT status, count(*)::int AS n FROM work_items GROUP BY status');
  const workers = await listWorkers(ctx.db);
  const environments = await ctx.db.query<{ id: string; status: string; project_id: string }>('SELECT id, status, project_id FROM resources ORDER BY id');
  const events = await ctx.db.query<{ seq: number }>('SELECT coalesce(max(seq), 0)::int AS seq FROM events');
  const uncovered = await uncoveredRequirements(ctx.db, now);
  return {
    now,
    /** False when the server only shows: the screen then offers no action. */
    canAct: ctx.readOnly !== true,
    items: Object.fromEntries(byStatus.rows.map((row) => [row.status, row.n])),
    inbox: { approvals: (await inbox(ctx.db)).length, deployments: (await openDeployments(ctx.db)).length },
    workers: { alive: workers.filter((worker) => workerState(worker, now) === 'alive').length, total: workers.length },
    environments: environments.rows.map((row) => ({ id: row.id, projectId: row.project_id, status: row.status })),
    uncovered: uncovered.map((entry) => ({ requires: entry.requires, lacking: entry.lacking, items: entry.items.length })),
    lastEvent: events.rows[0]?.seq ?? 0,
  };
}

async function projects(ctx: ApiContext, id?: string) {
  const { rows } = await ctx.db.query<{ id: string; updated_at: Date }>('SELECT id, updated_at FROM projects WHERE ($1::text IS NULL OR id = $1) ORDER BY id', [id ?? null]);
  const list = [];
  for (const row of rows) {
    const { profile } = (await getProject(ctx.db, row.id))!;
    list.push({
      id: row.id,
      repo: profile.repo,
      defaultBranch: profile.defaultBranch,
      mirrors: profile.upstream ? { source: profile.upstream.source, ref: profile.upstream.ref } : null,
      risk: profile.dev.risk,
      checks: profile.dev.checks.map((check) => [check.command, ...check.args].join(' ')),
      qa: profile.qa ? { suite: { kind: profile.qa.suite.kind, repo: profile.qa.suite.repo, ref: profile.qa.suite.ref }, environment: profile.qa.environment.resourceId, deployedBy: profile.qa.environment.manual ? 'person' : 'harness' } : null,
      tracker: profile.tracker ? { kind: profile.tracker.kind, url: profile.tracker.url, project: profile.tracker.project } : null,
      codeHost: profile.codeHost ? { kind: profile.codeHost.kind, url: profile.codeHost.url, project: profile.codeHost.project, feedback: profile.codeHost.feedback ?? 'none', artifacts: profile.codeHost.artifacts?.jobs ?? [] } : null,
      knowledge: profile.knowledge ? { kind: profile.knowledge.kind, where: profile.knowledge.kind === 'files' ? profile.knowledge.dir : profile.knowledge.url, records: knowledgeTargetOf(profile.knowledge) } : null,
      queue: { classes: queueClassesOf(profile.queue), defaultClass: profile.queue?.defaultClass ?? DEFAULT_QUEUE_CLASS, maxConcurrent: profile.queue?.maxConcurrent ?? null },
      updatedAt: row.updated_at,
    });
  }
  return list;
}

async function environments(ctx: ApiContext, id?: string) {
  const overview = await resourceOverview(ctx.db, id);
  const list = [];
  // testData: the data spaces nobody showed to be empty, which keep the environment out of use.
  for (const entry of overview) list.push({ ...entry.resource, lease: leaseView(entry.lease), note: entry.note, noteAt: entry.noteAt, testData: (await pendingNamespaces(ctx.db, entry.resource.id)).map(namespaceView) });
  return list;
}

async function environmentDetail(ctx: ApiContext, id: string) {
  const [environment] = await environments(ctx, id);
  if (!environment) notFound(`Environment ${id}`);
  const deployments = await ctx.db.query(
    `SELECT work_item_id AS "workItemId", purpose, adapter, commit_sha AS commit, verification_level AS level, ok, started_at AS "startedAt", finished_at AS "finishedAt"
     FROM qa_deployments WHERE resource_id = $1 ORDER BY id DESC LIMIT 30`,
    [id],
  );
  const leases = await ctx.db.query("SELECT * FROM leases WHERE kind = 'resource' AND target_id = $1 ORDER BY lease_id DESC LIMIT 15", [id]);
  return { ...environment, deployments: deployments.rows, leases: leases.rows.map((row) => leaseView(toLease(row))) };
}

async function workItems(ctx: ApiContext, url: URL) {
  const filters: string[] = [];
  const values: unknown[] = [];
  for (const [param, column] of [['project', 'project_id'], ['status', 'status'], ['type', 'type'], ['pool', 'pool']] as const) {
    const value = url.searchParams.get(param);
    if (value === null) continue;
    values.push(value.split(','));
    filters.push(`${column} = ANY($${values.length})`);
  }
  values.push(pageSize(url, 50));
  const { rows } = await ctx.db.query<{ id: string }>(`SELECT id FROM work_items ${filters.length > 0 ? `WHERE ${filters.join(' AND ')}` : ''} ORDER BY created_at DESC, id DESC LIMIT $${values.length}`, values);
  const items = [];
  for (const row of rows) items.push(itemSummary((await getWorkItem(ctx.db, row.id))!));
  return items;
}

async function workItemDetail(ctx: ApiContext, id: string) {
  const item = await getWorkItem(ctx.db, id);
  if (!item) return notFound(`Work item ${id}`);
  let root = item;
  while (root.parentId) root = (await getWorkItem(ctx.db, root.parentId))!;
  const chain = (await listItems(ctx.db, { rootId: root.id })).map(itemSummary);
  const completion = await ctx.db.query<{ payload: Record<string, unknown>; occurred_at: Date }>("SELECT payload, occurred_at FROM events WHERE work_item_id = $1 AND type = 'work_item.completed' ORDER BY seq DESC LIMIT 1", [id]);
  const runs = await ctx.db.query(
    `SELECT run_id AS "runId", status, effort, cost_usd AS "costUsd", duration_ms AS "durationMs", num_turns AS "numTurns", started_at AS "startedAt", notes->>'role' AS role
     FROM runs WHERE work_item_id = $1 ORDER BY started_at`,
    [id],
  );
  // removedAt: retention took the file off the disk; its hash stays (WP-ADR-058).
  const evidence = await ctx.db.query('SELECT kind, path, sha256, size_bytes AS "sizeBytes", removed_at AS "removedAt" FROM artifacts WHERE work_item_id = $1 ORDER BY id', [id]);
  const done = completion.rows[0];
  return {
    ...itemDetail(item),
    completion: done ? { at: done.occurred_at, reasons: Array.isArray(done.payload.reasons) ? done.payload.reasons : [], tests: done.payload.tests ?? null, level: done.payload.level ?? null, issue: done.payload.issue ?? null, issueUrl: done.payload.issue_url ?? null } : null,
    chain,
    runs: runs.rows,
    evidence: evidence.rows,
    // The data space of each of its runs, and what became of the data (WP-ADR-055).
    testData: (await listNamespaces(ctx.db, { workItemId: id })).map(namespaceView),
    timings: await itemTimings(ctx.db, id),
  };
}

const namespaceView = (space: DataNamespace) => ({ namespace: space.id, workItemId: space.workItemId, resourceId: space.resourceId, attempt: space.attempt, status: space.status, reason: typeof space.details.reason === 'string' ? space.details.reason : null, createdAt: space.createdAt, closedAt: space.closedAt });

/** What each stage costs, per project and kind of item, over the last days (QA.txt 14.3). */
async function timings(ctx: ApiContext, url: URL) {
  const asked = Number(url.searchParams.get('days') ?? 30);
  const days = Number.isFinite(asked) && asked > 0 ? Math.min(asked, 3650) : 30;
  const projectId = url.searchParams.get('project');
  const queueClass = url.searchParams.get('class');
  const since = new Date(ctx.now().getTime() - days * 86_400_000);
  return { days, since, stages: await timingStats(ctx.db, { since, ...(projectId ? { projectId } : {}), ...(queueClass ? { queueClass } : {}) }) };
}

/** How often tests fail, how often one is unstable and how many reworks QA sends back (QA.txt 13.1). */
async function quality(ctx: ApiContext, url: URL) {
  const asked = Number(url.searchParams.get('days') ?? 30);
  const days = Number.isFinite(asked) && asked > 0 ? Math.min(asked, 3650) : 30;
  const projectId = url.searchParams.get('project');
  const since = new Date(ctx.now().getTime() - days * 86_400_000);
  return { days, since, projects: await qaStats(ctx.db, { since, ...(projectId ? { projectId } : {}) }) };
}

async function inboxView(ctx: ApiContext) {
  const deployments = await openDeployments(ctx.db);
  return {
    approvals: (await inbox(ctx.db)).map(itemDetail),
    deployments: deployments.map(({ item, ask, claimedBy, until, overdue }) => ({ ...itemSummary(item), purpose: ask.purpose, commit: ask.commit, resourceId: ask.resource_id, url: ask.url, qaItem: ask.qa_item, steps: path.join(ask.package_dir, 'deployment-steps.md'), expiresAt: ask.expires_at, claimedBy, until, overdue })),
  };
}

async function workers(ctx: ApiContext) {
  const now = ctx.now();
  return {
    workers: (await listWorkers(ctx.db)).map((worker) => ({ ...worker, state: workerState(worker, now) })),
    uncovered: await uncoveredRequirements(ctx.db, now),
  };
}

async function events(ctx: ApiContext, url: URL) {
  const after = Number(url.searchParams.get('after') ?? 0);
  const limit = pageSize(url, 100);
  // Without a starting point, the latest ones; with one, what came after it, in order.
  const { rows } = Number.isInteger(after) && after > 0
    ? await ctx.db.query('SELECT seq, type, occurred_at, project_id, work_item_id, resource_id, actor_kind, actor_id, payload FROM events WHERE seq > $1 ORDER BY seq LIMIT $2', [after, limit])
    : await ctx.db.query('SELECT * FROM (SELECT seq, type, occurred_at, project_id, work_item_id, resource_id, actor_kind, actor_id, payload FROM events ORDER BY seq DESC LIMIT $1) latest ORDER BY seq', [limit]);
  return rows.map((row) => ({ seq: row.seq, type: row.type, at: row.occurred_at, projectId: row.project_id, workItemId: row.work_item_id, resourceId: row.resource_id, actor: { kind: row.actor_kind, id: row.actor_id }, payload: row.payload }));
}

const text = (value: unknown): string | undefined => (typeof value === 'string' && value.trim() !== '' ? value.trim() : undefined);
const textList = (value: unknown): string[] => (Array.isArray(value) ? value.filter((entry): entry is string => typeof entry === 'string' && entry.trim() !== '') : []);

/**
 * What a person does from the screen (the owner's decision of 2026-12-29): the same functions the
 * command line calls, with the same rules. An approval still covers exactly what was reviewed.
 */
async function act(ctx: ApiContext, resource: string, id: string | undefined, verb: string | undefined, body: Record<string, unknown>): Promise<unknown> {
  const now = ctx.now();
  const note = text(body.note);
  if (resource === 'approvals' && id && (verb === 'approve' || verb === 'reject')) {
    if (verb === 'reject' && !note) throw new HttpError(400, 'Rejecting needs a note with the reason.');
    const result = await decideApproval(ctx.db, id, verb === 'approve' ? 'approved' : 'rejected', ctx.actor, note, now, { revise: body.revise === true, dataDir: ctx.dataDir });
    return {
      id,
      decision: verb === 'approve' ? 'approved' : 'rejected',
      subjectHash: result.subjectHash,
      // The harness neither merges nor pushes: these are for the person to run.
      mergeCommand: result.mergeCommand,
      push: result.push?.line ?? null,
      queued: result.queued,
      notices: result.notices,
      issue: result.issue ? { id: result.issue.issue.id, url: result.issue.issue.url, status: result.issue.issue.status, created: result.issue.created } : null,
      entry: result.entry ? { ref: result.entry.ref, created: result.entry.created } : null,
    };
  }
  if (resource === 'deployments' && id && verb) {
    const operator = ctx.actor.id;
    if (verb === 'claim') {
      const claim = await claimDeployment(ctx.db, id, operator, now, ctx.actor);
      return claim.claimed ? { id, claimed: true, resourceId: claim.ask.resource_id, until: claim.until, steps: claim.steps } : { id, claimed: false, reason: claim.reason };
    }
    if (verb === 'done' || verb === 'failed') {
      const commit = text(body.commit);
      const log = text(body.log);
      const result = await reportDeployment(ctx.db, id, { operator, outcome: verb === 'done' ? 'deployed' : 'failed', ...(commit ? { commit } : {}), ...(note ? { note } : {}), ...(log ? { log } : {}) }, now, ctx.actor);
      return { id, ok: result.ok, status: result.request.status, verdict: result.request.verdict, ready: result.verification.ready, reportedCommit: result.verification.reportedCommit, level: result.verification.level, needs: result.ask.minimum, next: result.next };
    }
    if (verb === 'cancel') {
      const cancelled = await cancelDeployment(ctx.db, id, note ?? '', now, ctx.actor);
      return { id, cancelled: true, qaItem: cancelled.qaItem, approvalId: cancelled.approvalId };
    }
  }
  if (resource === 'work-items' && id !== undefined && verb === 'prioritize') {
    const asked = text(body.class);
    if (!asked) throw new HttpError(400, 'Changing the queue class of an item needs "class".');
    const moved = await changeQueueClass(ctx.db, id, asked, now, ctx.actor);
    return { id, queueClass: moved.queueClass, changed: moved.changed };
  }
  if (resource === 'work-items' && id === undefined) {
    const projectId = text(body.project) ?? '';
    const goal = text(body.goal) ?? '';
    const queueClass = text(body.class);
    if (body.type === 'dev') {
      const risk = text(body.risk);
      const knowledgeQuery = text(body.kb);
      return queueDev(ctx.db, { projectId, goal, ...(risk ? { risk } : {}), ...(queueClass ? { queueClass } : {}), ...(knowledgeQuery ? { knowledgeQuery } : {}), allow: textList(body.allow), deny: textList(body.deny), reopen: textList(body.reopen) }, now, ctx.actor);
    }
    if (body.type === 'qa' && body.mr !== undefined && body.mr !== null && body.mr !== '') {
      // A merge request of the project's code host, at the head the host names (WP-ADR-052).
      const queued = await queueQaForMergeRequest(ctx.db, { projectId, iid: Number(String(body.mr).replace(/^!/, '')), ...(goal ? { goal } : {}), ...(queueClass ? { queueClass } : {}) }, now, ctx.actor, ctx.codeHosts);
      return { id: queued.id, created: queued.created, commit: queued.commit, superseded: queued.superseded, queueClass: queued.queueClass, branch: queued.branch, mergeRequest: { iid: queued.mergeRequest.iid, title: queued.mergeRequest.title, url: queued.mergeRequest.url } };
    }
    if (body.type === 'qa') return queueQa(ctx.db, { projectId, goal, branch: text(body.branch) ?? '', ...(queueClass ? { queueClass } : {}) }, now, ctx.actor);
    throw new HttpError(400, 'type is "dev" (a change for an agent) or "qa" (QA of an existing branch).');
  }
  if (resource === 'workers' && id === 'stop' && verb === undefined) {
    return { asked: await requestStop(ctx.db, now, text(body.id)) };
  }
  return notFound('That address');
}

const MAX_DIFF_CHARS = 300_000;

/** What a person reads before deciding: the draft of a ticket or of a knowledge base entry as it is now, or the diff of a change. */
async function approvalMaterial(ctx: ApiContext, id: string, what: string): Promise<unknown> {
  const item = await getWorkItem(ctx.db, id);
  if (!item || item.type !== 'approval') return notFound(`Approval ${id}`);
  if (what === 'draft') {
    const knowledge = knowledgeOf(item);
    if (knowledge) {
      const file = draftFileOf(knowledge.dir, knowledge.target.kind);
      const shared = { id, kind: 'knowledge', subject: knowledge.title, priority: null, attachments: [], file, target: knowledge.target, proposedSha256: knowledge.draft_sha256 };
      try {
        const folder = readDraftFolder(knowledge.dir, knowledge.target, knowledge.filename ?? undefined);
        return { ...shared, description: draftText(folder.draft), currentSha256: folder.hash, stale: entryStaleReason(knowledge) };
      } catch (error) {
        return { ...shared, description: null, currentSha256: null, stale: (error as Error).message };
      }
    }
    const ticket = ticketOf(item);
    if (!ticket) return notFound(`A draft for ${id}`);
    const stale = draftStaleReason(ticket);
    try {
      const folder = readTicketFolder(ticket.dir);
      return { id, subject: folder.draft.subject, priority: folder.draft.priority, description: folder.draft.description, attachments: folder.attachments.map((entry) => ({ name: entry.filename, sizeBytes: entry.sizeBytes })), file: path.join(ticket.dir, 'draft.md'), proposedSha256: ticket.draft_sha256, currentSha256: folder.hash, stale };
    } catch (error) {
      return { id, subject: ticket.subject, priority: ticket.priority, description: null, attachments: [], file: path.join(ticket.dir, 'draft.md'), proposedSha256: ticket.draft_sha256, currentSha256: null, stale: (error as Error).message };
    }
  }
  const subject = (item.envelope.subject ?? null) as Subject | null;
  if (!subject) return notFound(`A diff for ${id}`);
  const stale = staleReason(subject);
  let diff = '';
  try {
    diff = diffText(subject.repo, subject.base, subject.commit);
  } catch (error) {
    return { id, branch: subject.branch, base: subject.base, commit: subject.commit, diff: null, truncated: false, stale: stale ?? (error as Error).message };
  }
  return { id, branch: subject.branch, base: subject.base, commit: subject.commit, diff: diff.slice(0, MAX_DIFF_CHARS), truncated: diff.length > MAX_DIFF_CHARS, stale };
}

/** The addresses that take a POST: everything else only reads. */
const isAction = (resource: string | undefined, id: string | undefined, verb: string | undefined): boolean =>
  (resource === 'approvals' && id !== undefined && (verb === 'approve' || verb === 'reject')) ||
  (resource === 'deployments' && id !== undefined && ['claim', 'done', 'failed', 'cancel'].includes(verb ?? '')) ||
  (resource === 'work-items' && (id === undefined ? verb === undefined : verb === 'prioritize')) ||
  (resource === 'workers' && id === 'stop' && verb === undefined);

/** Answers one call of the API. Throws HttpError for what is not there or not allowed. */
export async function route(ctx: ApiContext, method: string, url: URL, body: Record<string, unknown> | null = null): Promise<unknown> {
  if (!url.pathname.startsWith(`${API_PREFIX}/`)) return notFound('That address');
  const [resource, id, verb, ...more] = url.pathname.slice(API_PREFIX.length + 1).split('/').map(decodeURIComponent);
  if (more.length > 0 || id === '' || verb === '') return notFound('That address');
  if (method === 'POST') {
    if (!isAction(resource, id, verb)) throw new HttpError(405, 'That address only reads: use GET.');
    if (ctx.readOnly) throw new HttpError(403, 'This server was started to show only: it takes no action.');
    return act(ctx, resource!, id, verb, body ?? {});
  }
  if (resource === 'approvals' && id !== undefined && (verb === 'draft' || verb === 'diff')) return approvalMaterial(ctx, id, verb);
  if (verb !== undefined) return notFound('That address');
  switch (resource) {
    case 'summary':
      return id === undefined ? summary(ctx) : notFound('That address');
    case 'projects': {
      const list = await projects(ctx, id);
      return id === undefined ? list : (list[0] ?? notFound(`Project ${id}`));
    }
    case 'environments':
      return id === undefined ? environments(ctx) : environmentDetail(ctx, id);
    case 'work-items':
      return id === undefined ? workItems(ctx, url) : workItemDetail(ctx, id);
    case 'inbox':
      return id === undefined ? inboxView(ctx) : notFound('That address');
    case 'workers':
      return id === undefined ? workers(ctx) : notFound('That address');
    case 'events':
      return id === undefined ? events(ctx, url) : notFound('That address');
    case 'timings':
      return id === undefined ? timings(ctx, url) : notFound('That address');
    case 'qa-stats':
      return id === undefined ? quality(ctx, url) : notFound('That address');
    default:
      return notFound('That address');
  }
}

/** The status a failure answers with. Messages are written for the person: they are passed on. */
function failure(error: unknown): { status: number; error: string } {
  const message = error instanceof Error ? error.message : String(error);
  if (error instanceof HttpError) return { status: error.status, error: message };
  if (error instanceof StaleApprovalError || error instanceof LeaseStateError) return { status: 409, error: message };
  if (error instanceof TrackerError || error instanceof KnowledgeError || error instanceof CodeHostError || error instanceof UpstreamError) return { status: 502, error: message };
  if (error instanceof RequestError || error instanceof AdmissionError || error instanceof DraftError) return { status: 400, error: message };
  // What the domain refuses in its own words (an item that is not an approval, a project that is not registered).
  return error instanceof Error && !(error instanceof TypeError) && !('code' in error) ? { status: 422, error: message } : { status: 500, error: 'The harness could not answer that.' };
}

const HEADERS = { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', 'x-content-type-options': 'nosniff' };
const MAX_BODY_BYTES = 256 * 1024;

function readBody(request: http.IncomingMessage): Promise<Record<string, unknown>> {
  return new Promise((resolve, reject) => {
    if (!/^application\/json\b/i.test(String(request.headers['content-type'] ?? ''))) {
      request.resume();
      return reject(new HttpError(415, 'Send the request as application/json.'));
    }
    const chunks: Buffer[] = [];
    let size = 0;
    let tooLarge = false;
    request.on('data', (chunk: Buffer) => {
      if (tooLarge) return;
      size += chunk.length;
      if (size > MAX_BODY_BYTES) {
        // Answer now and let the rest arrive unread: closing the socket here would hide the reason from the caller.
        tooLarge = true;
        chunks.length = 0;
        return reject(new HttpError(413, `The request is larger than ${MAX_BODY_BYTES} bytes.`));
      }
      chunks.push(chunk);
    });
    request.on('error', reject);
    request.on('end', () => {
      if (tooLarge) return;
      const raw = Buffer.concat(chunks).toString('utf8').trim();
      if (raw === '') return resolve({});
      try {
        const parsed: unknown = JSON.parse(raw);
        if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return reject(new HttpError(400, 'The request body must be a JSON object.'));
        resolve(parsed as Record<string, unknown>);
      } catch {
        reject(new HttpError(400, 'The request body is not valid JSON.'));
      }
    });
  });
}

/** The screen (WP-ADR-048): a fixed list of files, so no address can reach anything else on disk. */
const WEB_ROOT = path.join(REPO_ROOT, 'web');
const SCREEN: Record<string, { file: string; type: string }> = {
  '/': { file: 'index.html', type: 'text/html; charset=utf-8' },
  '/assets/app.css': { file: 'app.css', type: 'text/css; charset=utf-8' },
  '/assets/app.js': { file: 'app.js', type: 'text/javascript; charset=utf-8' },
  '/assets/strings.js': { file: 'strings.js', type: 'text/javascript; charset=utf-8' },
};

/**
 * The page may load only its own files and talk only to this server: no inline script or style, no
 * other origin, no frame around it. Text that agents and test suites wrote is shown on it.
 */
export const CONTENT_SECURITY_POLICY = "default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; img-src 'self' data:; base-uri 'none'; form-action 'none'; frame-ancestors 'none'";

/** The files of the screen hold no secret, so they need no token; they are still served to this machine only. */
function serveScreen(request: http.IncomingMessage, response: http.ServerResponse, pathname: string, port: number): void {
  const headers = { 'cache-control': 'no-store', 'x-content-type-options': 'nosniff', 'referrer-policy': 'no-referrer', 'x-frame-options': 'DENY', 'content-security-policy': CONTENT_SECURITY_POLICY };
  const plain = (status: number, text: string, extra: Record<string, string> = {}): void => {
    response.writeHead(status, { ...headers, 'content-type': 'text/plain; charset=utf-8', ...extra });
    response.end(text);
  };
  request.resume();
  if (!localHosts(port).has(String(request.headers.host ?? '').toLowerCase())) return plain(403, 'This server only answers to this machine by its own address.');
  if (request.method !== 'GET') return plain(405, 'Only GET is supported.', { allow: 'GET' });
  const entry = SCREEN[pathname];
  if (!entry) return plain(404, 'Not found.');
  fs.readFile(path.join(WEB_ROOT, entry.file), (error, content) => {
    if (error) return plain(500, 'The screen could not be read.');
    response.writeHead(200, { ...headers, 'content-type': entry.type });
    response.end(content);
  });
}

export function createApiServer(ctx: ApiContext): http.Server {
  const server = http.createServer((request, response) => {
    const send = (status: number, body: unknown, extra: Record<string, string> = {}): void => {
      if (response.headersSent) return;
      response.writeHead(status, { ...HEADERS, ...extra });
      response.end(JSON.stringify(body));
    };
    const address = server.address();
    const port = typeof address === 'object' && address ? address.port : 0;
    const pathname = (request.url ?? '/').split('?')[0]!;
    if (pathname !== '/api' && !pathname.startsWith('/api/')) return serveScreen(request, response, pathname, port);
    const refused = refusal(request, port, ctx.token);
    if (refused) {
      request.resume();
      return send(refused.status, { error: refused.error }, refused.allow ? { allow: refused.allow } : {});
    }
    const url = new URL(request.url ?? '/', `http://127.0.0.1:${port}`);
    const method = request.method ?? 'GET';
    (method === 'POST' ? readBody(request) : Promise.resolve(null))
      .then((body) => route(ctx, method, url, body))
      .then(
        (body) => send(200, body),
        (error: unknown) => {
          const failed = failure(error);
          send(failed.status, { error: failed.error }, failed.status === 405 ? { allow: 'GET' } : {});
        },
      );
  });
  return server;
}

/**
 * The token of this installation: a file next to the env file, outside the repository and the data
 * directory, created the first time. An agent cannot read it: its guard only lets it read its worktree.
 */
export function apiToken(envFile: string): { token: string; file: string; created: boolean } {
  const file = path.join(path.dirname(envFile), 'api-token');
  if (fs.existsSync(file)) {
    const token = fs.readFileSync(file, 'utf8').trim();
    if (token.length >= 32) return { token, file, created: false };
  }
  const token = crypto.randomBytes(32).toString('hex');
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, `${token}\n`, { mode: 0o600 });
  return { token, file, created: true };
}

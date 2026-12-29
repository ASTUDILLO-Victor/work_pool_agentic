// Queuing work a person asks for: a change for an agent, or QA of an existing branch. One place for
// the command line and the API (WP-ADR-047), so both admit exactly the same items.
import { mergeBase } from './approvals.ts';
import type { Pool } from './db/pool.ts';
import type { Actor } from './events.ts';
import { branchExists, diffText, headSha, sha256 } from './git.ts';
import { newChange, newItemId, qaRequirements, type Subject } from './handlers/followups.ts';
import { emit, tx } from './events.ts';
import { requireProject, type Project } from './projects.ts';
import { getWorkItem, RISKS, submit, type Risk, type WorkItemEnvelope } from './queue.ts';
import { resolveQueueClass, UnknownQueueClassError, type QueueClass } from './queue-classes.ts';
import { reopenFiles } from './scope.ts';

export class RequestError extends Error {
  override name = 'RequestError';
}

/** The queue class a request asks for, or the project's default; an unknown one is the request's mistake. */
export function queueClassFor(project: Project, asked?: string): QueueClass {
  try {
    return resolveQueueClass(project.profile.queue, asked);
  } catch (error) {
    if (error instanceof UnknownQueueClassError) throw new RequestError(error.message);
    throw error;
  }
}

export interface DevRequest {
  projectId: string;
  goal: string;
  /** Default: the risk of the project profile. */
  risk?: string;
  /** Narrows the scope of the profile. */
  allow?: string[];
  /** Adds to the profile's denials; never replaces them, so forbidden zones stay closed. */
  deny?: string[];
  /** Test files that fail on the base branch, opened for this item (WP-ADR-022). */
  reopen?: string[];
  /** The queue class (WP-ADR-049). Default: the project's. */
  queueClass?: string;
  /** What to search the project's knowledge base for, instead of the words of the goal (WP-ADR-050). */
  knowledgeQuery?: string;
}

export interface QueuedDev {
  id: string;
  risk: Risk;
  reopened: string[];
  queueClass: QueueClass;
}

export async function queueDev(db: Pool, request: DevRequest, now: Date, actor: Actor): Promise<QueuedDev> {
  if (!request.projectId?.trim() || !request.goal?.trim()) throw new RequestError('A change needs a project and a goal.');
  const project = await requireProject(db, request.projectId);
  const dev = project.profile.dev;
  const risk = (request.risk ?? dev.risk) as Risk;
  if (!RISKS.includes(risk)) throw new RequestError('The risk must be R0, R1, R2 or R3.');
  const allow = request.allow && request.allow.length > 0 ? request.allow : dev.scopeAllow;
  const reopen = request.reopen ?? [];
  const opened = reopen.length > 0 ? reopenFiles(dev, allow, reopen) : { scope: { allow, deny: dev.scopeDeny }, checks: dev.checks, reopened: [] };
  const queueClass = queueClassFor(project, request.queueClass);
  const id = newItemId(now);
  const envelope: WorkItemEnvelope = {
    id,
    type: 'dev',
    pool: 'dev',
    project_id: project.id,
    risk,
    priority: queueClass.priority,
    queue_class: queueClass.name,
    idempotency_key: `${project.id}:dev:${id}`,
    goal: request.goal.trim(),
    inputs: [{ kind: 'branch', ref: project.profile.defaultBranch, sha: headSha(project.profile.repo, project.profile.defaultBranch) }],
    scope: { allow: opened.scope.allow, deny: [...opened.scope.deny, ...(request.deny ?? [])] },
    requires: ['provider:anthropic', 'git'],
    deliverable: { kind: 'patch' },
    budget: { minutes_max: dev.timeoutMinutes, on_exceed: 'abort', usd_max: dev.budgetUsd },
    checks: opened.checks,
    ...(opened.reopened.length > 0 ? { reopened: opened.reopened } : {}),
    ...(request.knowledgeQuery?.trim() ? { knowledge_query: request.knowledgeQuery.trim() } : {}),
  };
  await submit(db, envelope, now, actor);
  return { id, risk, reopened: opened.reopened, queueClass };
}

export interface QaRequest {
  projectId: string;
  branch: string;
  /** What the change is meant to do: without it, a rework can only guess. */
  goal: string;
  /** The queue class (WP-ADR-049). Default: the project's. */
  queueClass?: string;
  /** What else travels with the item: the merge request the branch is the head of (WP-ADR-052). */
  fields?: Record<string, unknown>;
}

export interface QueuedQa {
  id: string;
  /** False when that commit was already queued with the pinned suite. */
  created: boolean;
  commit: string;
  /** What was still pending of the same branch at an older commit (WP-ADR-038). */
  superseded: string[];
  queueClass: QueueClass;
}

export async function queueQa(db: Pool, request: QaRequest, now: Date, actor: Actor): Promise<QueuedQa> {
  if (!request.projectId?.trim() || !request.branch?.trim() || !request.goal?.trim()) throw new RequestError('QA needs a project, a branch and the goal of the change.');
  const project = await requireProject(db, request.projectId);
  const qa = project.profile.qa;
  if (!qa) throw new RequestError(`Project ${project.id} has no QA profile.`);
  const repo = project.profile.repo;
  const branch = request.branch.trim();
  if (!branchExists(repo, branch)) throw new RequestError(`Branch ${branch} does not exist in ${repo}.`);
  const commit = headSha(repo, `refs/heads/${branch}`);
  const base = mergeBase(repo, project.profile.defaultBranch, commit);
  const subject: Subject = { repo, branch, base, commit, diff_sha256: sha256(diffText(repo, base, commit)) };
  const queueClass = queueClassFor(project, request.queueClass);
  const id = newItemId(now);
  const queued = await submit(db, {
    id,
    type: 'qa',
    pool: 'qa',
    project_id: project.id,
    risk: project.profile.dev.risk,
    priority: queueClass.priority,
    queue_class: queueClass.name,
    idempotency_key: `${project.id}:qa:${commit}:${qa.suite.ref}`,
    // The same branch sent again at a newer commit supersedes what is pending of this one (WP-ADR-038).
    change: newChange(`qa:${project.id}:${branch}`, id, now),
    goal: request.goal.trim(),
    inputs: [{ kind: 'commit', ...subject }],
    scope: { allow: project.profile.dev.scopeAllow, deny: project.profile.dev.scopeDeny },
    requires: qaRequirements(project),
    deliverable: { kind: 'verdict' },
    budget: { minutes_max: 30, on_exceed: 'abort' },
    resource_id: qa.environment.resourceId,
    subject,
    checks: project.profile.dev.checks,
    ...request.fields,
  }, now, actor);
  if (!queued.created) return { id: queued.id, created: false, commit, superseded: [], queueClass };
  const superseded = (await db.query<{ id: string }>("SELECT work_item_id AS id FROM events WHERE type = 'work_item.superseded' AND payload->>'by' = $1 ORDER BY seq", [id])).rows.map((row) => row.id);
  return { id, created: true, commit, superseded, queueClass };
}

const PRIORITY_NUMBER: Record<string, number> = { P0: 0, P1: 1, P2: 2, P3: 3 };

/**
 * Moves work that has not finished to another queue class: what became urgent goes ahead, what can
 * wait steps back (WP-ADR-049). It reaches the item and everything handed off from it that is still
 * open; what a worker has in hand keeps running, and what it hands off next follows the new class.
 */
export async function changeQueueClass(db: Pool, itemId: string, asked: string, now: Date, actor: Actor): Promise<{ queueClass: QueueClass; changed: string[] }> {
  const item = await getWorkItem(db, itemId);
  if (!item) throw new RequestError(`Work item ${itemId} does not exist.`);
  const queueClass = queueClassFor(await requireProject(db, item.projectId), asked);
  return tx(db, async (client) => {
    const { rows } = await client.query<{ id: string; was: string | null }>(
      `WITH RECURSIVE chain AS (
         SELECT id FROM work_items WHERE id = $1
         UNION ALL
         SELECT w.id FROM work_items w JOIN chain c ON w.parent_id = c.id
       ), before AS (
         SELECT w.id, w.envelope->>'queue_class' AS was FROM work_items w JOIN chain USING (id)
         WHERE w.status NOT IN ('completed', 'failed', 'cancelled', 'superseded', 'dead_letter')
       )
       UPDATE work_items w
       SET priority = $2, envelope = w.envelope || jsonb_build_object('priority', $3::text, 'queue_class', $4::text), updated_at = CASE WHEN w.status = 'queued' THEN w.updated_at ELSE $5 END
       FROM before WHERE w.id = before.id
       RETURNING w.id, before.was`,
      [itemId, PRIORITY_NUMBER[queueClass.priority], queueClass.priority, queueClass.name, now],
    );
    if (rows.length === 0) throw new RequestError(`${itemId} and what came from it are already finished: there is nothing left to reorder.`);
    for (const row of rows) {
      emit(client, { type: 'work_item.queue_class_changed', actor, occurredAt: now, projectId: item.projectId, workItemId: row.id, payload: { from: row.was, to: queueClass.name, priority: queueClass.priority } });
    }
    return { queueClass, changed: rows.map((row) => row.id) };
  });
}

// Work items: admission, claiming and fenced completion (WORK-POOL-AGENT.md sections 3, 4 and 5).
import type { Pool, Queryable } from './db/pool.ts';
import { emit, SYSTEM, tx, type Actor } from './events.ts';
import { acquireLease, recoverLease, LeaseStateError, StaleFencingTokenError, type Lease } from './leases.ts';
import { recordTiming } from './timings.ts';

export const WORK_ITEM_TYPES = ['spec', 'dev', 'review', 'qa', 'deploy_request', 'approval', 'rework', 'maintenance', 'delivery'] as const;
export type WorkItemType = (typeof WORK_ITEM_TYPES)[number];
export const RISKS = ['R0', 'R1', 'R2', 'R3'] as const;
export type Risk = (typeof RISKS)[number];
export type Verdict = 'PASSED' | 'PASSED_WITH_WARNINGS' | 'FAILED' | 'BLOCKED' | 'INFRA_FAILURE' | 'NEEDS_REVIEW';
export type WorkItemStatus =
  | 'queued' | 'leased' | 'running' | 'waiting_dependency' | 'awaiting_approval' | 'blocked'
  | 'retry_scheduled' | 'completed' | 'failed' | 'cancelled' | 'superseded' | 'dead_letter';

/**
 * A verification command the harness runs itself, without a shell: `command` and its `args`.
 * kind "jest-baseline": the suite already fails on the base branch, so the check passes when no test
 * fails beyond the `baseline` list (failing test ids recorded when the project was added).
 */
export interface Check {
  command: string;
  args: string[];
  kind?: 'exit-code' | 'jest-baseline';
  baseline?: string[];
  /** Agents may run it followed by paths inside the worktree, to focus on some tests (WP-ADR-023). */
  acceptsPaths?: boolean;
}

/** The input envelope (section 3.2). Fields beyond these travel untouched in `envelope`. */
export interface WorkItemEnvelope {
  id: string;
  type: WorkItemType;
  pool: string;
  project_id: string;
  risk: Risk;
  priority?: 'P0' | 'P1' | 'P2' | 'P3';
  /** The queue class the work was queued under (WP-ADR-049); the items handed off from it inherit it. */
  queue_class?: string;
  idempotency_key: string;
  goal: string;
  inputs: unknown[];
  scope: { allow: string[]; deny?: string[] };
  requires?: string[];
  deliverable: { kind: string; [key: string]: unknown };
  budget: { minutes_max: number; on_exceed: 'return_partial' | 'escalate' | 'abort'; [key: string]: unknown };
  checks?: Check[];
  parent_id?: string;
  resource_id?: string;
  [key: string]: unknown;
}

export interface WorkItem {
  id: string;
  type: WorkItemType;
  pool: string;
  projectId: string;
  risk: Risk;
  priority: number;
  status: WorkItemStatus;
  verdict: Verdict | null;
  requires: string[];
  attempts: number;
  parentId: string | null;
  resourceId: string | null;
  branch: string | null;
  envelope: WorkItemEnvelope;
  /** When a retry_scheduled item goes back to the queue (WP-ADR-037). */
  retryAt?: Date | null;
  createdAt: Date;
  updatedAt: Date;
}

export class AdmissionError extends Error {
  override name = 'AdmissionError';
  readonly problems: string[];
  constructor(problems: string[]) {
    super(`Work item rejected at admission: ${problems.join('; ')}`);
    this.problems = problems;
  }
}

interface WorkItemRow {
  id: string;
  type: WorkItemType;
  pool: string;
  project_id: string;
  risk: Risk;
  priority: number;
  status: WorkItemStatus;
  verdict: Verdict | null;
  requires: string[];
  attempts: number;
  parent_id: string | null;
  resource_id: string | null;
  branch: string | null;
  envelope: WorkItemEnvelope;
  retry_at: Date | null;
  created_at: Date;
  updated_at: Date;
}

function toWorkItem(row: WorkItemRow): WorkItem {
  return {
    id: row.id,
    type: row.type,
    pool: row.pool,
    projectId: row.project_id,
    risk: row.risk,
    priority: row.priority,
    status: row.status,
    verdict: row.verdict,
    requires: row.requires,
    attempts: row.attempts,
    parentId: row.parent_id,
    resourceId: row.resource_id,
    branch: row.branch,
    envelope: row.envelope,
    retryAt: row.retry_at ?? null,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

const isText = (value: unknown): value is string => typeof value === 'string' && value.trim() !== '';

/** Admission checks from section 3.2, plus WP-ADR-016: a dev item needs a verification command. */
export function admissionProblems(envelope: Partial<WorkItemEnvelope>): string[] {
  const problems: string[] = [];
  for (const key of ['id', 'pool', 'project_id', 'goal', 'idempotency_key'] as const) {
    if (!isText(envelope[key])) problems.push(`${key} is required`);
  }
  if (!WORK_ITEM_TYPES.includes(envelope.type as WorkItemType)) problems.push('type is not a known work item type');
  if (!RISKS.includes(envelope.risk as Risk)) problems.push('risk must be R0, R1, R2 or R3');
  if (!Array.isArray(envelope.inputs) || envelope.inputs.length === 0) problems.push('inputs must list at least one input');
  if (!Array.isArray(envelope.scope?.allow) || envelope.scope.allow.length === 0) problems.push('scope.allow must list at least one path');
  if (!isText(envelope.deliverable?.kind)) problems.push('deliverable.kind is required');
  if (typeof envelope.budget?.minutes_max !== 'number' || envelope.budget.minutes_max <= 0) problems.push('budget.minutes_max must be a positive number');
  if (!isText(envelope.budget?.on_exceed)) problems.push('budget.on_exceed is required');
  if (envelope.type === 'dev' || envelope.type === 'rework') {
    const checks = envelope.checks;
    if (!Array.isArray(checks) || checks.length === 0) problems.push('a dev item needs at least one check the harness can run (WP-ADR-016)');
    else if (checks.some((c) => !isText(c?.command) || !Array.isArray(c.args))) problems.push('every check needs a command and an args list');
  }
  return problems;
}

const PRIORITY: Record<string, number> = { P0: 0, P1: 1, P2: 2, P3: 3 };
const PRIORITY_NAMES = ['P0', 'P1', 'P2', 'P3'] as const;

/**
 * An item handed off from another keeps the queue class of the work it comes from (WP-ADR-049): the
 * review, the QA and the approval of a hotfix move ahead with it, not only its first item. An item
 * that names its own class keeps it.
 */
async function withQueueClassOfParent(db: Queryable, envelope: WorkItemEnvelope): Promise<WorkItemEnvelope> {
  if (typeof envelope.queue_class === 'string' || !envelope.parent_id) return envelope;
  const { rows } = await db.query<{ priority: number; queue_class: string | null }>("SELECT priority, envelope->>'queue_class' AS queue_class FROM work_items WHERE id = $1", [envelope.parent_id]);
  const parent = rows[0];
  if (!parent) return envelope;
  return { ...envelope, priority: PRIORITY_NAMES[parent.priority] ?? 'P1', ...(parent.queue_class ? { queue_class: parent.queue_class } : {}) };
}

/** Admits a work item. Submitting the same idempotency key again returns the existing item. */
export async function submit(db: Queryable, envelope: WorkItemEnvelope, now: Date, actor: Actor = SYSTEM): Promise<{ id: string; created: boolean }> {
  const problems = admissionProblems(envelope);
  if (problems.length > 0) throw new AdmissionError(problems);

  return tx(db, async (client) => {
    const stored = await withQueueClassOfParent(client, envelope);
    const inserted = await client.query<{ id: string }>(
      `INSERT INTO work_items (id, type, pool, project_id, risk, priority, requires, idempotency_key, envelope,
                               parent_id, resource_id, created_at, updated_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $12)
       ON CONFLICT (idempotency_key) DO NOTHING
       RETURNING id`,
      [
        envelope.id,
        envelope.type,
        envelope.pool,
        envelope.project_id,
        envelope.risk,
        PRIORITY[stored.priority ?? 'P1'],
        envelope.requires ?? [],
        envelope.idempotency_key,
        stored,
        envelope.parent_id ?? null,
        envelope.resource_id ?? null,
        now,
      ],
    );
    if (inserted.rows[0]) {
      emit(client, {
        type: 'work_item.submitted',
        actor,
        occurredAt: now,
        projectId: envelope.project_id,
        workItemId: envelope.id,
        resourceId: envelope.resource_id ?? null,
        payload: { type: envelope.type, pool: envelope.pool, risk: envelope.risk, parentId: envelope.parent_id ?? null, goal: envelope.goal },
      });
      const change = envelope.change as { key?: unknown } | undefined;
      if (typeof change?.key === 'string') await supersedeOlder(client, change.key, now, actor);
      return { id: inserted.rows[0].id, created: true };
    }
    const existing = await client.query<{ id: string }>('SELECT id FROM work_items WHERE idempotency_key = $1', [envelope.idempotency_key]);
    return { id: existing.rows[0]!.id, created: false };
  });
}

/**
 * A newer version of a change supersedes what is still pending of the older ones (section 8, QA.txt
 * 7.2; WP-ADR-038). Within one change key, the current version is the newest origin. Every item of
 * another origin that has not started is superseded: queued (an approval in the inbox included),
 * waiting for its retry, or waiting for a deployment nobody claimed, together with that request.
 * Nothing in progress is touched: it finishes, and an approval it leaves behind is stale.
 */
export async function supersedeOlder(db: Queryable, key: string, now: Date, actor: Actor = SYSTEM): Promise<string[]> {
  return tx(db, async (client) => {
    const { rows } = await client.query<WorkItemRow & { by: string; was: string }>(
      `WITH current AS (
         SELECT envelope->'change'->>'origin' AS origin FROM work_items
         WHERE envelope->'change'->>'key' = $1
         ORDER BY (envelope->'change'->>'at')::timestamptz DESC, created_at DESC, id DESC LIMIT 1
       ), stale AS (
         SELECT w.id, w.status AS was FROM work_items w, current
         WHERE w.envelope->'change'->>'key' = $1 AND w.envelope->'change'->>'origin' <> current.origin
           AND (w.status IN ('queued', 'retry_scheduled')
                OR (w.status = 'waiting_dependency' AND NOT EXISTS (
                      SELECT 1 FROM work_items c WHERE c.parent_id = w.id AND c.status IN ('leased', 'running'))))
       )
       UPDATE work_items w SET status = 'superseded', retry_at = NULL, updated_at = $2
       FROM stale, current
       WHERE w.id = stale.id AND w.status IN ('queued', 'retry_scheduled', 'waiting_dependency')
       RETURNING w.*, current.origin AS by, stale.was`,
      [key, now],
    );
    for (const row of rows) {
      emit(client, { type: 'work_item.superseded', actor, occurredAt: now, projectId: row.project_id, workItemId: row.id, payload: { key, by: row.by, was: row.was } });
    }
    return rows.map((row) => row.id);
  });
}

/**
 * The change itself went away (its merge request was closed or merged): everything of it that has
 * not started is cancelled, by the same rule as a newer version would supersede it. Nothing in
 * progress is touched: it finishes, and what it leaves behind is about a change that is no more.
 */
export async function cancelPending(db: Queryable, key: string, reason: string, now: Date, actor: Actor = SYSTEM): Promise<string[]> {
  return tx(db, async (client) => {
    const { rows } = await client.query<WorkItemRow & { was: string }>(
      `WITH pending AS (
         SELECT w.id, w.status AS was FROM work_items w
         WHERE w.envelope->'change'->>'key' = $1
           AND (w.status IN ('queued', 'retry_scheduled')
                OR (w.status = 'waiting_dependency' AND NOT EXISTS (
                      SELECT 1 FROM work_items c WHERE c.parent_id = w.id AND c.status IN ('leased', 'running'))))
       )
       UPDATE work_items w SET status = 'cancelled', retry_at = NULL, updated_at = $2
       FROM pending
       WHERE w.id = pending.id AND w.status IN ('queued', 'retry_scheduled', 'waiting_dependency')
       RETURNING w.*, pending.was`,
      [key, now],
    );
    for (const row of rows) {
      emit(client, { type: 'work_item.cancelled', actor, occurredAt: now, projectId: row.project_id, workItemId: row.id, payload: { key, reason, was: row.was } });
    }
    return rows.map((row) => row.id);
  });
}

export async function getWorkItem(db: Queryable, id: string): Promise<WorkItem | null> {
  const { rows } = await db.query<WorkItemRow>('SELECT * FROM work_items WHERE id = $1', [id]);
  return rows[0] ? toWorkItem(rows[0]) : null;
}

/** Items, newest first; with `rootId`, the item and every item handed off from it. */
export async function listItems(db: Queryable, options: { rootId?: string; limit?: number } = {}): Promise<WorkItem[]> {
  if (options.rootId) {
    const { rows } = await db.query<WorkItemRow>(
      `WITH RECURSIVE chain AS (
         SELECT * FROM work_items WHERE id = $1
         UNION ALL
         SELECT w.* FROM work_items w JOIN chain c ON w.parent_id = c.id
       ) SELECT * FROM chain ORDER BY created_at, id`,
      [options.rootId],
    );
    return rows.map(toWorkItem);
  }
  const { rows } = await db.query<WorkItemRow>('SELECT * FROM work_items ORDER BY created_at DESC, id DESC LIMIT $1', [options.limit ?? 30]);
  return rows.map(toWorkItem);
}

export interface ClaimOptions {
  workerId: string;
  capabilities: string[];
  pools: string[];
  ttlSeconds: number;
  now: Date;
}

/**
 * Takes the next eligible item for a worker: queued, in one of its pools, with every required
 * capability covered and, when it needs a resource, that resource available and unleased (4.3), or
 * already held for this very item (a QA item back from a manual deployment, WP-ADR-033).
 * Highest priority first, then oldest. SKIP LOCKED lets many workers claim at once without
 * waiting on each other or taking the same item.
 *
 * A project may cap how many of its items are in hand at once (`queue.maxConcurrent`, WP-ADR-049):
 * when it is full, its items are passed over and the next project's are taken.
 */
export async function claimNext(pool: Pool, options: ClaimOptions): Promise<{ item: WorkItem; lease: Lease } | null> {
  const actor: Actor = { kind: 'system', id: options.workerId };
  return tx(pool, async (client) => {
    const candidate = (full: string[]) => client.query<WorkItemRow & { cap: number | null }>(
      `SELECT w.*, (p.profile->'queue'->>'maxConcurrent')::int AS cap FROM work_items w
       LEFT JOIN projects p ON p.id = w.project_id
       WHERE w.status = 'queued' AND w.pool = ANY($1::text[]) AND w.requires <@ $2::text[]
         AND w.project_id <> ALL($3::text[])
         AND (w.resource_id IS NULL OR EXISTS (
               SELECT 1 FROM resources r
               WHERE r.id = w.resource_id AND r.status = 'AVAILABLE'
                 AND NOT EXISTS (SELECT 1 FROM leases l WHERE l.kind = 'resource' AND l.target_id = r.id AND l.status IN ('active', 'expired')))
             OR EXISTS (
               SELECT 1 FROM leases l
               WHERE l.kind = 'resource' AND l.target_id = w.resource_id AND l.status = 'active' AND l.owner_item_id = w.id))
       ORDER BY w.priority, w.created_at, w.id
       FOR UPDATE OF w SKIP LOCKED
       LIMIT 1`,
      [options.pools, options.capabilities, full],
    );
    const full: string[] = [];
    let row: (WorkItemRow & { cap: number | null }) | undefined;
    for (;;) {
      row = (await candidate(full)).rows[0];
      if (!row) return null;
      if (row.cap === null) break;
      // One claim at a time for a capped project: two workers cannot both take its last free place.
      await client.query('SELECT pg_advisory_xact_lock(hashtext($1))', [`claim:${row.project_id}`]);
      const inHand = await client.query<{ n: number }>("SELECT count(*)::int AS n FROM work_items WHERE project_id = $1 AND status IN ('leased', 'running')", [row.project_id]);
      if (inHand.rows[0]!.n < row.cap) break;
      full.push(row.project_id);
    }

    const lease = await acquireLease(client, {
      kind: 'work',
      targetId: row.id,
      ownerItemId: row.id,
      holder: { kind: 'worker', id: options.workerId },
      term: { ttlSeconds: options.ttlSeconds },
      now: options.now,
      actor,
    });
    if (!lease) throw new LeaseStateError(`Work item ${row.id} is queued but still has an open lease.`);

    const updated = await client.query<WorkItemRow>(
      "UPDATE work_items SET status = 'leased', attempts = attempts + 1, updated_at = $2 WHERE id = $1 RETURNING *",
      [row.id, options.now],
    );
    const item = toWorkItem(updated.rows[0]!);
    emit(client, { type: 'work_item.claimed', actor, occurredAt: options.now, projectId: item.projectId, workItemId: item.id, leaseId: lease.leaseId, payload: { attempt: item.attempts, fencingToken: lease.fencingToken } });
    // How long it waited for a worker, an environment or a free place: since it last entered the queue.
    await recordTiming(client, item, 'queue_wait', row.updated_at, options.now);
    return { item, lease };
  });
}

const FENCED = `EXISTS (SELECT 1 FROM leases l WHERE l.kind = 'work' AND l.target_id = w.id AND l.status = 'active' AND l.fencing_token = $2)`;

/** Moves a leased item to running. Rejected unless `token` holds the item's active lease. */
export async function markRunning(db: Queryable, itemId: string, token: number, now: Date, actor: Actor = SYSTEM): Promise<void> {
  await tx(db, async (client) => {
    const { rows } = await client.query<WorkItemRow>(
      `UPDATE work_items w SET status = 'running', updated_at = $3 WHERE w.id = $1 AND w.status = 'leased' AND ${FENCED} RETURNING *`,
      [itemId, token, now],
    );
    if (!rows[0]) throw new StaleFencingTokenError(`work:${itemId}`, token);
    emit(client, { type: 'work_item.running', actor, occurredAt: now, projectId: rows[0].project_id, workItemId: itemId });
  });
}

/** Records the item's working branch, guarded by the fencing token. */
export async function setBranch(db: Queryable, itemId: string, token: number, branch: string, now: Date): Promise<void> {
  const { rowCount } = await db.query(`UPDATE work_items w SET branch = $3, updated_at = $4 WHERE w.id = $1 AND ${FENCED}`, [itemId, token, branch, now]);
  if (!rowCount) throw new StaleFencingTokenError(`work:${itemId}`, token);
}

export interface Completion {
  status: 'completed' | 'failed' | 'blocked';
  verdict: Verdict | null;
  /** What the outcome rests on (commit, checks, reasons); kept in the completion event. */
  details?: Record<string, unknown>;
}

/** Records the outcome and releases the work lease in one transaction, guarded by the fencing token. */
export async function completeItem(db: Queryable, itemId: string, token: number, completion: Completion, now: Date, actor: Actor = SYSTEM): Promise<WorkItem> {
  return tx(db, async (client) => {
    const updated = await client.query<WorkItemRow>(
      `UPDATE work_items w SET status = $3, verdict = $4, updated_at = $5
       WHERE w.id = $1 AND w.status IN ('leased', 'running') AND ${FENCED}
       RETURNING *`,
      [itemId, token, completion.status, completion.verdict, now],
    );
    if (!updated.rows[0]) throw new StaleFencingTokenError(`work:${itemId}`, token);
    const released = await client.query<{ lease_id: number }>(
      "UPDATE leases SET status = 'released', ended_at = $3, end_reason = $4 WHERE kind = 'work' AND target_id = $1 AND fencing_token = $2 RETURNING lease_id",
      [itemId, token, now, completion.status],
    );
    const item = toWorkItem(updated.rows[0]);
    emit(client, {
      type: 'work_item.completed',
      actor,
      occurredAt: now,
      projectId: item.projectId,
      workItemId: itemId,
      leaseId: released.rows[0]?.lease_id ?? null,
      payload: { status: completion.status, verdict: completion.verdict, ...completion.details },
    });
    return item;
  });
}

/**
 * Closes an item that needs no worker (an approval decided by a person). There is no lease to
 * fence with: the guard is that the item is still queued in the human pool.
 */
export async function closeHumanItem(db: Queryable, itemId: string, completion: Completion, now: Date, actor: Actor): Promise<WorkItem> {
  return tx(db, async (client) => {
    const { rows } = await client.query<WorkItemRow>(
      `UPDATE work_items SET status = $2, verdict = $3, updated_at = $4 WHERE id = $1 AND pool = 'human' AND status = 'queued' RETURNING *`,
      [itemId, completion.status, completion.verdict, now],
    );
    if (!rows[0]) throw new LeaseStateError(`Work item ${itemId} is not waiting for a person.`);
    const item = toWorkItem(rows[0]);
    emit(client, { type: 'work_item.completed', actor, occurredAt: now, projectId: item.projectId, workItemId: itemId, payload: { status: completion.status, verdict: completion.verdict, ...completion.details } });
    // How long it sat in the inbox: the part of the cycle that is a person's, not a machine's.
    await recordTiming(client, { ...item, attempts: Math.max(1, item.attempts) }, 'decision_wait', item.createdAt, now);
    return item;
  });
}

/**
 * After a work lease expired and someone confirmed its worker is gone: closes the lease and puts
 * the item back in the queue, or in dead_letter once it has used up its attempts (section 5.3).
 */
export async function recoverWorkItem(
  db: Queryable,
  leaseId: number,
  note: string,
  now: Date,
  maxAttempts = 3,
  actor: Actor = SYSTEM,
): Promise<WorkItem> {
  return tx(db, async (client) => {
    const lease = await recoverLease(client, leaseId, note, now, actor);
    if (lease.kind !== 'work') throw new LeaseStateError(`Lease ${leaseId} is a ${lease.kind} lease, not a work lease.`);
    const updated = await client.query<WorkItemRow>(
      `UPDATE work_items SET status = CASE WHEN attempts >= $2 THEN 'dead_letter' ELSE 'queued' END, updated_at = $3
       WHERE id = $1 AND status IN ('leased', 'running')
       RETURNING *`,
      [lease.targetId, maxAttempts, now],
    );
    if (!updated.rows[0]) throw new LeaseStateError(`Work item ${lease.targetId} was not in progress.`);
    const item = toWorkItem(updated.rows[0]);
    emit(client, { type: 'work_item.recovered', actor, occurredAt: now, projectId: item.projectId, workItemId: item.id, leaseId, payload: { status: item.status, attempts: item.attempts, note } });
    return item;
  });
}

/**
 * Parks a claimed item until `dependencyId` is done (a QA item waiting for a person to deploy) and
 * releases its work lease. Waiting on a person is not a failed attempt, so it is not counted.
 */
export async function suspendItem(db: Queryable, itemId: string, token: number, dependencyId: string, now: Date, actor: Actor = SYSTEM): Promise<void> {
  await tx(db, async (client) => {
    const { rows } = await client.query<WorkItemRow>(
      `UPDATE work_items w SET status = 'waiting_dependency', attempts = greatest(attempts - 1, 0), updated_at = $3
       WHERE w.id = $1 AND w.status IN ('leased', 'running') AND ${FENCED} RETURNING *`,
      [itemId, token, now],
    );
    if (!rows[0]) throw new StaleFencingTokenError(`work:${itemId}`, token);
    await client.query("UPDATE leases SET status = 'released', ended_at = $3, end_reason = $4 WHERE kind = 'work' AND target_id = $1 AND fencing_token = $2", [itemId, token, now, `waiting for ${dependencyId}`]);
    emit(client, { type: 'work_item.waiting', actor, occurredAt: now, projectId: rows[0].project_id, workItemId: itemId, payload: { on: dependencyId } });
  });
}

/** Puts a waiting item back in the queue once what it waited for is done. */
export async function resumeItem(db: Queryable, itemId: string, after: string, now: Date, actor: Actor = SYSTEM): Promise<void> {
  await tx(db, async (client) => {
    const { rows } = await client.query<WorkItemRow>(
      "UPDATE work_items SET status = 'queued', updated_at = $2 WHERE id = $1 AND status = 'waiting_dependency' RETURNING *",
      [itemId, now],
    );
    if (!rows[0]) throw new LeaseStateError(`Work item ${itemId} is not waiting for anything.`);
    emit(client, { type: 'work_item.resumed', actor, occurredAt: now, projectId: rows[0].project_id, workItemId: itemId, payload: { after } });
  });
}

/**
 * Closes a waiting item whose dependency will never come (a deployment nobody claimed). There is no
 * lease to fence with: the guard is that the item is still waiting.
 */
export async function closeWaitingItem(db: Queryable, itemId: string, completion: Completion, now: Date, actor: Actor): Promise<WorkItem> {
  return tx(db, async (client) => {
    const { rows } = await client.query<WorkItemRow>(
      "UPDATE work_items SET status = $2, verdict = $3, updated_at = $4 WHERE id = $1 AND status = 'waiting_dependency' RETURNING *",
      [itemId, completion.status, completion.verdict, now],
    );
    if (!rows[0]) throw new LeaseStateError(`Work item ${itemId} is not waiting for anything.`);
    const item = toWorkItem(rows[0]);
    emit(client, { type: 'work_item.completed', actor, occurredAt: now, projectId: item.projectId, workItemId: itemId, payload: { status: completion.status, verdict: completion.verdict, ...completion.details } });
    return item;
  });
}

/**
 * Parks an item that failed for a reason outside the change until `retryAt` (section 5.3, WP-ADR-037),
 * releasing its work lease. The attempt counts: after the last one, the item closes as before.
 */
export async function scheduleRetry(db: Queryable, itemId: string, token: number, retryAt: Date, reasons: string[], now: Date, actor: Actor = SYSTEM): Promise<void> {
  await tx(db, async (client) => {
    const { rows } = await client.query<WorkItemRow>(
      `UPDATE work_items w SET status = 'retry_scheduled', retry_at = $3, updated_at = $4
       WHERE w.id = $1 AND w.status IN ('leased', 'running') AND ${FENCED} RETURNING *`,
      [itemId, token, retryAt, now],
    );
    if (!rows[0]) throw new StaleFencingTokenError(`work:${itemId}`, token);
    await client.query("UPDATE leases SET status = 'released', ended_at = $3, end_reason = 'retry scheduled' WHERE kind = 'work' AND target_id = $1 AND fencing_token = $2", [itemId, token, now]);
    emit(client, { type: 'work_item.retry_scheduled', actor, occurredAt: now, projectId: rows[0].project_id, workItemId: itemId, payload: { attempt: rows[0].attempts, at: retryAt.toISOString(), reasons } });
  });
}

/** Puts back in the queue every retry whose time has come. Run by the worker loop and by `sweep`. */
export async function releaseDueRetries(db: Queryable, now: Date, actor: Actor = SYSTEM): Promise<string[]> {
  return tx(db, async (client) => {
    const { rows } = await client.query<WorkItemRow>(
      "UPDATE work_items SET status = 'queued', retry_at = NULL, updated_at = $1 WHERE status = 'retry_scheduled' AND retry_at <= $1 RETURNING *",
      [now],
    );
    for (const row of rows) emit(client, { type: 'work_item.retry_due', actor, occurredAt: now, projectId: row.project_id, workItemId: row.id, payload: { attempt: row.attempts + 1 } });
    return rows.map((row) => row.id);
  });
}

/** Returns a claimed item to the queue without counting the attempt (it could not start, e.g. its resource was taken). */
export async function returnToQueue(db: Queryable, itemId: string, token: number, reason: string, now: Date, actor: Actor = SYSTEM): Promise<void> {
  await tx(db, async (client) => {
    const { rows } = await client.query<WorkItemRow>(
      `UPDATE work_items w SET status = 'queued', attempts = greatest(attempts - 1, 0), updated_at = $3
       WHERE w.id = $1 AND w.status IN ('leased', 'running') AND ${FENCED} RETURNING *`,
      [itemId, token, now],
    );
    if (!rows[0]) throw new StaleFencingTokenError(`work:${itemId}`, token);
    await client.query("UPDATE leases SET status = 'released', ended_at = $3, end_reason = $4 WHERE kind = 'work' AND target_id = $1 AND fencing_token = $2", [itemId, token, now, `returned: ${reason}`]);
    emit(client, { type: 'work_item.returned', actor, occurredAt: now, projectId: rows[0].project_id, workItemId: itemId, payload: { reason } });
  });
}

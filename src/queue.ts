// Work items: admission, claiming and fenced completion (WORK-POOL-AGENT.md sections 3, 4 and 5).
import { withTransaction, type Pool, type Queryable } from './db/pool.ts';
import { acquireLease, recoverLease, LeaseStateError, StaleFencingTokenError, type Lease } from './leases.ts';

export const WORK_ITEM_TYPES = ['spec', 'dev', 'review', 'qa', 'deploy_request', 'approval', 'rework', 'maintenance'] as const;
export type WorkItemType = (typeof WORK_ITEM_TYPES)[number];
export const RISKS = ['R0', 'R1', 'R2', 'R3'] as const;
export type Risk = (typeof RISKS)[number];
export type Verdict = 'PASSED' | 'PASSED_WITH_WARNINGS' | 'FAILED' | 'BLOCKED' | 'INFRA_FAILURE' | 'NEEDS_REVIEW';
export type WorkItemStatus =
  | 'queued' | 'leased' | 'running' | 'waiting_dependency' | 'awaiting_approval' | 'blocked'
  | 'retry_scheduled' | 'completed' | 'failed' | 'cancelled' | 'superseded' | 'dead_letter';

/** The input envelope (section 3.2). Fields beyond these travel untouched in `envelope`. */
export interface WorkItemEnvelope {
  id: string;
  type: WorkItemType;
  pool: string;
  project_id: string;
  risk: Risk;
  priority?: 'P0' | 'P1' | 'P2' | 'P3';
  idempotency_key: string;
  goal: string;
  inputs: unknown[];
  scope: { allow: string[]; deny?: string[] };
  requires?: string[];
  deliverable: { kind: string; [key: string]: unknown };
  budget: { minutes_max: number; on_exceed: 'return_partial' | 'escalate' | 'abort'; [key: string]: unknown };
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
  envelope: WorkItemEnvelope;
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
  envelope: WorkItemEnvelope;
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
    envelope: row.envelope,
  };
}

const isText = (value: unknown): value is string => typeof value === 'string' && value.trim() !== '';

/** Admission checks from section 3.2: an item missing any of these is rejected. */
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
  return problems;
}

const PRIORITY: Record<string, number> = { P0: 0, P1: 1, P2: 2, P3: 3 };

/** Admits a work item. Submitting the same idempotency key again returns the existing item. */
export async function submit(db: Queryable, envelope: WorkItemEnvelope, now: Date): Promise<{ id: string; created: boolean }> {
  const problems = admissionProblems(envelope);
  if (problems.length > 0) throw new AdmissionError(problems);

  const inserted = await db.query<{ id: string }>(
    `INSERT INTO work_items (id, type, pool, project_id, risk, priority, requires, idempotency_key, envelope, created_at, updated_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $10)
     ON CONFLICT (idempotency_key) DO NOTHING
     RETURNING id`,
    [
      envelope.id,
      envelope.type,
      envelope.pool,
      envelope.project_id,
      envelope.risk,
      PRIORITY[envelope.priority ?? 'P1'],
      envelope.requires ?? [],
      envelope.idempotency_key,
      envelope,
      now,
    ],
  );
  if (inserted.rows[0]) return { id: inserted.rows[0].id, created: true };

  const existing = await db.query<{ id: string }>('SELECT id FROM work_items WHERE idempotency_key = $1', [envelope.idempotency_key]);
  return { id: existing.rows[0]!.id, created: false };
}

export async function getWorkItem(db: Queryable, id: string): Promise<WorkItem | null> {
  const { rows } = await db.query<WorkItemRow>('SELECT * FROM work_items WHERE id = $1', [id]);
  return rows[0] ? toWorkItem(rows[0]) : null;
}

export interface ClaimOptions {
  workerId: string;
  capabilities: string[];
  pools: string[];
  ttlSeconds: number;
  now: Date;
}

/**
 * Takes the next eligible item for a worker: queued, in one of its pools, and with every
 * required capability covered. Highest priority first, then oldest. SKIP LOCKED lets many
 * workers claim at once without waiting on each other or taking the same item.
 */
export async function claimNext(pool: Pool, options: ClaimOptions): Promise<{ item: WorkItem; lease: Lease } | null> {
  return withTransaction(pool, async (client) => {
    const candidate = await client.query<WorkItemRow>(
      `SELECT * FROM work_items
       WHERE status = 'queued' AND pool = ANY($1::text[]) AND requires <@ $2::text[]
       ORDER BY priority, created_at, id
       FOR UPDATE SKIP LOCKED
       LIMIT 1`,
      [options.pools, options.capabilities],
    );
    const row = candidate.rows[0];
    if (!row) return null;

    const lease = await acquireLease(client, {
      kind: 'work',
      targetId: row.id,
      ownerItemId: row.id,
      holder: { kind: 'worker', id: options.workerId },
      term: { ttlSeconds: options.ttlSeconds },
      now: options.now,
    });
    if (!lease) throw new LeaseStateError(`Work item ${row.id} is queued but still has an open lease.`);

    const updated = await client.query<WorkItemRow>(
      "UPDATE work_items SET status = 'leased', attempts = attempts + 1, updated_at = $2 WHERE id = $1 RETURNING *",
      [row.id, options.now],
    );
    return { item: toWorkItem(updated.rows[0]!), lease };
  });
}

/** Moves a leased item to running. Rejected unless `token` holds the item's active lease. */
export async function markRunning(db: Queryable, itemId: string, token: number, now: Date): Promise<void> {
  const { rowCount } = await db.query(
    `UPDATE work_items w SET status = 'running', updated_at = $3
     WHERE w.id = $1 AND w.status = 'leased'
       AND EXISTS (SELECT 1 FROM leases l WHERE l.kind = 'work' AND l.target_id = w.id AND l.status = 'active' AND l.fencing_token = $2)`,
    [itemId, token, now],
  );
  if (!rowCount) throw new StaleFencingTokenError(`work:${itemId}`, token);
}

export interface Completion {
  status: 'completed' | 'failed' | 'blocked';
  verdict: Verdict | null;
}

/** Records the outcome and releases the work lease in one transaction, guarded by the fencing token. */
export async function completeItem(pool: Pool, itemId: string, token: number, completion: Completion, now: Date): Promise<WorkItem> {
  return withTransaction(pool, async (client) => {
    const updated = await client.query<WorkItemRow>(
      `UPDATE work_items w SET status = $3, verdict = $4, updated_at = $5
       WHERE w.id = $1 AND w.status IN ('leased', 'running')
         AND EXISTS (SELECT 1 FROM leases l WHERE l.kind = 'work' AND l.target_id = w.id AND l.status = 'active' AND l.fencing_token = $2)
       RETURNING *`,
      [itemId, token, completion.status, completion.verdict, now],
    );
    if (!updated.rows[0]) throw new StaleFencingTokenError(`work:${itemId}`, token);
    await client.query(
      "UPDATE leases SET status = 'released', ended_at = $3, end_reason = $4 WHERE kind = 'work' AND target_id = $1 AND fencing_token = $2",
      [itemId, token, now, completion.status],
    );
    return toWorkItem(updated.rows[0]);
  });
}

/**
 * After a work lease expired and someone confirmed its worker is gone: closes the lease and puts
 * the item back in the queue, or in dead_letter once it has used up its attempts (section 5.3).
 */
export async function recoverWorkItem(
  pool: Pool,
  leaseId: number,
  note: string,
  now: Date,
  maxAttempts = 3,
): Promise<WorkItem> {
  return withTransaction(pool, async (client) => {
    const lease = await recoverLease(client, leaseId, note, now);
    if (lease.kind !== 'work') throw new LeaseStateError(`Lease ${leaseId} is a ${lease.kind} lease, not a work lease.`);
    const updated = await client.query<WorkItemRow>(
      `UPDATE work_items SET status = CASE WHEN attempts >= $2 THEN 'dead_letter' ELSE 'queued' END, updated_at = $3
       WHERE id = $1 AND status IN ('leased', 'running')
       RETURNING *`,
      [lease.targetId, maxAttempts, now],
    );
    if (!updated.rows[0]) throw new LeaseStateError(`Work item ${lease.targetId} was not in progress.`);
    return toWorkItem(updated.rows[0]);
  });
}

// Hash-chained event ledger (WORK-POOL-AGENT.md section 11). The chain idea comes from
// base_conocimiento\kb-mcp-e7\src\access\audit.ts: hash = sha256(prev + event).
//
// Events are buffered per transaction and written right before COMMIT, after every other
// statement. The chain lock is therefore never held while waiting for a row lock, which keeps
// transactions from deadlocking on it.
import crypto from 'node:crypto';
import pg from 'pg';
import { withTransaction, type PoolClient, type Queryable } from './db/pool.ts';

export interface Actor {
  kind: 'agent' | 'human' | 'system';
  id: string;
}

export const SYSTEM: Actor = { kind: 'system', id: 'harness' };

export interface EventInput {
  type: string;
  actor: Actor;
  occurredAt?: Date;
  projectId?: string | null;
  workItemId?: string | null;
  runId?: string | null;
  leaseId?: number | null;
  resourceId?: string | null;
  payload?: Record<string, unknown>;
}

const GENESIS = '0'.repeat(64);
const CHAIN_LOCK_KEY = 727_002;
const buffers = new WeakMap<PoolClient, EventInput[]>();

/**
 * Runs `work` in a transaction that can emit events. Given the pool, it opens the transaction and
 * flushes the events before committing. Given a client, it must be one that tx() handed out: the
 * work joins that transaction and its events are flushed by the outer call.
 */
export async function tx<T>(db: Queryable, work: (client: PoolClient) => Promise<T>): Promise<T> {
  if (db instanceof pg.Pool) {
    return withTransaction(db, async (client) => {
      const buffer: EventInput[] = [];
      buffers.set(client, buffer);
      try {
        const result = await work(client);
        await flushEvents(client, buffer);
        return result;
      } finally {
        buffers.delete(client);
      }
    });
  }
  if (!buffers.has(db as PoolClient)) throw new Error('tx(): the client must come from an enclosing tx() call.');
  return work(db as PoolClient);
}

/** Queues an event; it is written when the enclosing tx() commits, and dropped if it rolls back. */
export function emit(client: PoolClient, event: EventInput): void {
  const buffer = buffers.get(client);
  if (!buffer) throw new Error('emit(): only inside tx().');
  buffer.push(event);
}

/** JSON with object keys sorted at every level, so the same event always hashes the same. */
export function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  if (value !== null && typeof value === 'object') {
    const entries = Object.entries(value as Record<string, unknown>)
      .filter(([, v]) => v !== undefined)
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
    return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${canonicalJson(v)}`).join(',')}}`;
  }
  return JSON.stringify(value);
}

interface EventRecord {
  event_id: string;
  type: string;
  occurred_at: string;
  project_id: string | null;
  work_item_id: string | null;
  run_id: string | null;
  lease_id: number | null;
  resource_id: string | null;
  actor_kind: Actor['kind'];
  actor_id: string;
  payload: Record<string, unknown>;
}

export function eventHash(prevHash: string, record: EventRecord): string {
  return crypto.createHash('sha256').update(prevHash).update(canonicalJson(record)).digest('hex');
}

async function flushEvents(client: PoolClient, events: EventInput[]): Promise<void> {
  if (events.length === 0) return;
  await client.query('SELECT pg_advisory_xact_lock($1)', [CHAIN_LOCK_KEY]);
  const last = await client.query<{ hash: string }>('SELECT hash FROM events ORDER BY seq DESC LIMIT 1');
  let prev = last.rows[0]?.hash ?? GENESIS;
  for (const event of events) {
    const record: EventRecord = {
      event_id: crypto.randomUUID(),
      type: event.type,
      occurred_at: (event.occurredAt ?? new Date()).toISOString(),
      project_id: event.projectId ?? null,
      work_item_id: event.workItemId ?? null,
      run_id: event.runId ?? null,
      lease_id: event.leaseId ?? null,
      resource_id: event.resourceId ?? null,
      actor_kind: event.actor.kind,
      actor_id: event.actor.id,
      // A round trip through JSON drops undefined values, exactly as jsonb will store the payload.
      payload: JSON.parse(JSON.stringify(event.payload ?? {})) as Record<string, unknown>,
    };
    const hash = eventHash(prev, record);
    await client.query(
      `INSERT INTO events (event_id, type, occurred_at, project_id, work_item_id, run_id, lease_id, resource_id,
                           actor_kind, actor_id, payload, prev_hash, hash)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13)`,
      [record.event_id, record.type, record.occurred_at, record.project_id, record.work_item_id, record.run_id,
        record.lease_id, record.resource_id, record.actor_kind, record.actor_id, record.payload, prev, hash],
    );
    prev = hash;
  }
}

/** Appends events in their own transaction (for callers that are not inside one). */
export async function appendEvents(db: Queryable, events: EventInput[]): Promise<void> {
  await tx(db, async (client) => {
    for (const event of events) emit(client, event);
  });
}

export interface ChainVerification {
  ok: boolean;
  events: number;
  brokenAt?: number;
  reason?: string;
}

interface EventRow extends Omit<EventRecord, 'occurred_at'> {
  seq: number;
  occurred_at: Date;
  prev_hash: string;
  hash: string;
}

/** Recomputes every hash in order. Reports the first event whose link or content does not match. */
export async function verifyChain(db: Queryable, pageSize = 1000): Promise<ChainVerification> {
  let prev = GENESIS;
  let after = 0;
  let count = 0;
  for (;;) {
    const { rows } = await db.query<EventRow>('SELECT * FROM events WHERE seq > $1 ORDER BY seq LIMIT $2', [after, pageSize]);
    if (rows.length === 0) return { ok: true, events: count };
    for (const row of rows) {
      if (row.prev_hash !== prev) return { ok: false, events: count, brokenAt: row.seq, reason: 'prev_hash does not match the previous event' };
      const record: EventRecord = {
        event_id: row.event_id,
        type: row.type,
        occurred_at: row.occurred_at.toISOString(),
        project_id: row.project_id,
        work_item_id: row.work_item_id,
        run_id: row.run_id,
        lease_id: row.lease_id,
        resource_id: row.resource_id,
        actor_kind: row.actor_kind,
        actor_id: row.actor_id,
        payload: row.payload,
      };
      if (eventHash(prev, record) !== row.hash) return { ok: false, events: count, brokenAt: row.seq, reason: 'content does not match its hash' };
      prev = row.hash;
      count++;
      after = row.seq;
    }
  }
}

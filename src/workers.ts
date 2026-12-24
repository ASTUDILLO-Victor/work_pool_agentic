// Registry of workers (WP-ADR-026): whether each one is alive, what it is doing, and the stop request a
// person sends with `worker stop`. The advisory lock in worker.ts still guarantees one instance per id;
// this table only makes that instance visible and stoppable.
import type { Queryable } from './db/pool.ts';

/**
 * The ids `worker start` launches (WP-ADR-035): the base id alone, or base-1 ... base-N. A restart
 * reuses the same ids, so each one recovers what its own previous instance left.
 */
export function workerIds(base: string, count: number): string[] {
  if (!Number.isInteger(count) || count < 1 || count > 8) throw new Error('--count is a whole number from 1 to 8.');
  return count === 1 ? [base] : Array.from({ length: count }, (_, index) => `${base}-${index + 1}`);
}

/** Seen within this window and not stopped: alive. Three missed heartbeats of 30 s. */
export const ALIVE_WINDOW_MS = 90_000;

export interface WorkerRow {
  workerId: string;
  host: string;
  pid: number;
  startedAt: Date;
  lastSeenAt: Date;
  currentItem: string | null;
  processed: number;
  stopRequestedAt: Date | null;
  stoppedAt: Date | null;
}

export type WorkerState = 'alive' | 'stopping' | 'stopped' | 'silent';

export function workerState(row: WorkerRow, now: Date): WorkerState {
  if (row.stoppedAt) return 'stopped';
  if (now.getTime() - row.lastSeenAt.getTime() > ALIVE_WINDOW_MS) return 'silent';
  return row.stopRequestedAt ? 'stopping' : 'alive';
}

interface Row {
  worker_id: string;
  host: string;
  pid: number;
  started_at: Date;
  last_seen_at: Date;
  current_item: string | null;
  processed: number;
  stop_requested_at: Date | null;
  stopped_at: Date | null;
}

const toWorker = (row: Row): WorkerRow => ({
  workerId: row.worker_id,
  host: row.host,
  pid: row.pid,
  startedAt: row.started_at,
  lastSeenAt: row.last_seen_at,
  currentItem: row.current_item,
  processed: row.processed,
  stopRequestedAt: row.stop_requested_at,
  stoppedAt: row.stopped_at,
});

/** A new run of a worker id starts clean: no stop request, nothing processed yet. */
export async function registerWorker(db: Queryable, worker: { workerId: string; host: string; pid: number }, now: Date): Promise<void> {
  await db.query(
    `INSERT INTO workers (worker_id, host, pid, started_at, last_seen_at, current_item, processed, stop_requested_at, stopped_at)
     VALUES ($1, $2, $3, $4, $4, NULL, 0, NULL, NULL)
     ON CONFLICT (worker_id) DO UPDATE SET host = EXCLUDED.host, pid = EXCLUDED.pid, started_at = EXCLUDED.started_at,
       last_seen_at = EXCLUDED.last_seen_at, current_item = NULL, processed = 0, stop_requested_at = NULL, stopped_at = NULL`,
    [worker.workerId, worker.host, worker.pid, now],
  );
}

export async function touchWorker(db: Queryable, workerId: string, now: Date): Promise<void> {
  await db.query('UPDATE workers SET last_seen_at = $2 WHERE worker_id = $1', [workerId, now]);
}

export async function setCurrentItem(db: Queryable, workerId: string, itemId: string | null, now: Date, finished = false): Promise<void> {
  await db.query(
    'UPDATE workers SET current_item = $2, last_seen_at = $3, processed = processed + $4 WHERE worker_id = $1',
    [workerId, itemId, now, finished ? 1 : 0],
  );
}

export async function stopRequested(db: Queryable, workerId: string): Promise<boolean> {
  const { rows } = await db.query<{ requested: boolean }>('SELECT stop_requested_at IS NOT NULL AS requested FROM workers WHERE worker_id = $1', [workerId]);
  return rows[0]?.requested ?? false;
}

/** Asks running workers to stop after their current item. Returns the ids that were asked. */
export async function requestStop(db: Queryable, now: Date, workerId?: string): Promise<string[]> {
  const { rows } = await db.query<{ worker_id: string }>(
    `UPDATE workers SET stop_requested_at = $1
     WHERE stopped_at IS NULL AND stop_requested_at IS NULL AND ($2::text IS NULL OR worker_id = $2)
     RETURNING worker_id`,
    [now, workerId ?? null],
  );
  return rows.map((row) => row.worker_id);
}

export async function markStopped(db: Queryable, workerId: string, now: Date): Promise<void> {
  await db.query('UPDATE workers SET stopped_at = $2, current_item = NULL, last_seen_at = $2 WHERE worker_id = $1', [workerId, now]);
}

export async function listWorkers(db: Queryable): Promise<WorkerRow[]> {
  const { rows } = await db.query<Row>('SELECT * FROM workers ORDER BY last_seen_at DESC');
  return rows.map(toWorker);
}

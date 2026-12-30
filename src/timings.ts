import type { Queryable } from './db/pool.ts';

/**
 * How long each stage of an item took (QA.txt 14.3; WP-ADR-049). The names are the ones of that
 * section, without the unit: every value is in seconds.
 *
 * Every item: queue_wait (queued until a worker took it) and total (the worker's whole turn).
 * A QA item also: lease_acquisition, deployment, environment_readiness, test_checkout,
 * test_execution, evidence_collection, failure_analysis and restore; and, when its project declares
 * data commands (WP-ADR-055), test_data_preparation and test_data_cleanup.
 * An approval: decision_wait (in the inbox until a person decided).
 */
export const STAGES = [
  'queue_wait',
  'lease_acquisition',
  'deployment',
  'environment_readiness',
  'test_data_preparation',
  'test_checkout',
  'test_execution',
  'test_data_cleanup',
  'evidence_collection',
  'failure_analysis',
  'restore',
  'decision_wait',
  'total',
] as const;

export type Stage = (typeof STAGES)[number];

/** What a timing needs to know about its item. */
export interface TimedItem {
  id: string;
  projectId: string;
  type: string;
  attempts: number;
  envelope: { queue_class?: unknown };
}

export interface StageTiming {
  stage: Stage;
  attempt: number;
  seconds: number;
  startedAt: Date;
}

const classOf = (item: TimedItem): string | null => (typeof item.envelope.queue_class === 'string' ? item.envelope.queue_class : null);

/** Records one stage. A clock that went backwards counts as zero: a timing is never negative. */
export async function recordTiming(db: Queryable, item: TimedItem, stage: Stage, startedAt: Date, finishedAt: Date): Promise<void> {
  const seconds = Math.max(0, (finishedAt.getTime() - startedAt.getTime()) / 1000);
  await db.query(
    `INSERT INTO stage_timings (work_item_id, project_id, item_type, queue_class, attempt, stage, seconds, started_at, recorded_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
    [item.id, item.projectId, item.type, classOf(item), item.attempts, stage, seconds, startedAt, finishedAt],
  );
}

/** A stage measured by hand: the same, with the seconds already known (a suite reports its own run time). */
export async function recordSeconds(db: Queryable, item: TimedItem, stage: Stage, seconds: number, finishedAt: Date): Promise<void> {
  const safe = Number.isFinite(seconds) && seconds > 0 ? seconds : 0;
  await recordTiming(db, item, stage, new Date(finishedAt.getTime() - safe * 1000), finishedAt);
}

export interface Timer {
  db: Queryable;
  now: () => Date;
  log?: (line: string) => void;
}

/**
 * Runs `work` and records how long it took, whether it ended well or threw. Measuring never changes
 * the outcome: when the timing itself cannot be written, the work's result stands and a line is logged.
 */
export async function timed<T>(timer: Timer, item: TimedItem, stage: Stage, work: () => Promise<T>): Promise<T> {
  const startedAt = timer.now();
  try {
    return await work();
  } finally {
    await note(timer, item, stage, startedAt, timer.now());
  }
}

/** Records a stage without ever throwing: a lost timing is logged, not raised. */
export async function note(timer: Timer, item: TimedItem, stage: Stage, startedAt: Date, finishedAt: Date): Promise<void> {
  try {
    await recordTiming(timer.db, item, stage, startedAt, finishedAt);
  } catch (error) {
    timer.log?.(`${item.id}: the time of ${stage} was not recorded: ${(error as Error).message}`);
  }
}

/** The stages of one item, in the order they happened. */
export async function itemTimings(db: Queryable, workItemId: string): Promise<StageTiming[]> {
  const { rows } = await db.query<{ stage: Stage; attempt: number; seconds: number; started_at: Date }>(
    'SELECT stage, attempt, seconds, started_at FROM stage_timings WHERE work_item_id = $1 ORDER BY id',
    [workItemId],
  );
  return rows.map((row) => ({ stage: row.stage, attempt: row.attempt, seconds: Number(row.seconds), startedAt: row.started_at }));
}

export interface StageStats {
  projectId: string;
  itemType: string;
  stage: Stage;
  /** How many times the stage was measured. */
  runs: number;
  median: number;
  p95: number;
  max: number;
  /** All of them added up: where the hours go. */
  total: number;
}

/**
 * What each stage costs, per project and kind of item, over what was recorded since `since`: how
 * many times, the median, the 95th percentile, the longest and the sum. Answers the questions of
 * QA.txt 14.3: how long QA takes, how many minutes go waiting for an environment, how long a
 * restore takes.
 */
export async function timingStats(db: Queryable, options: { since: Date; projectId?: string; queueClass?: string }): Promise<StageStats[]> {
  const { rows } = await db.query<{ project_id: string; item_type: string; stage: Stage; runs: number; median: number; p95: number; max: number; total: number }>(
    `SELECT project_id, item_type, stage, count(*)::int AS runs,
            percentile_cont(0.5) WITHIN GROUP (ORDER BY seconds) AS median,
            percentile_cont(0.95) WITHIN GROUP (ORDER BY seconds) AS p95,
            max(seconds) AS max, sum(seconds) AS total
     FROM stage_timings
     WHERE recorded_at >= $1 AND ($2::text IS NULL OR project_id = $2) AND ($3::text IS NULL OR queue_class = $3)
     GROUP BY project_id, item_type, stage`,
    [options.since, options.projectId ?? null, options.queueClass ?? null],
  );
  const order = (stage: Stage) => STAGES.indexOf(stage);
  return rows
    .map((row) => ({ projectId: row.project_id, itemType: row.item_type, stage: row.stage, runs: row.runs, median: Number(row.median), p95: Number(row.p95), max: Number(row.max), total: Number(row.total) }))
    .sort((a, b) => a.projectId.localeCompare(b.projectId) || a.itemType.localeCompare(b.itemType) || order(a.stage) - order(b.stage));
}

/** Seconds as a person reads them: 42 s, 3 min 05 s, 1 h 12 min. */
export function formatSeconds(seconds: number): string {
  const whole = Math.round(seconds);
  if (whole < 60) return seconds < 10 && seconds > 0 && whole !== seconds ? `${seconds.toFixed(1)} s` : `${whole} s`;
  if (whole < 3600) return `${Math.floor(whole / 60)} min ${String(whole % 60).padStart(2, '0')} s`;
  return `${Math.floor(whole / 3600)} h ${String(Math.floor((whole % 3600) / 60)).padStart(2, '0')} min`;
}

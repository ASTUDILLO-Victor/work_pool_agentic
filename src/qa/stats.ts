// The rates of QA (QA.txt 13.1; WP-ADR-056): how often tests fail, how often one is unstable, how
// many reworks QA sends back, and which tests are behind those numbers. Read from what each run
// recorded; nothing here changes a verdict.
import type { Queryable } from '../db/pool.ts';

export interface QaStats {
  projectId: string;
  /** Suite runs, and the QA items they belong to (a retried item runs more than once). */
  runs: number;
  items: number;
  tests: number;
  failedTests: number;
  /** Tests that passed only on a retry. */
  flakyTests: number;
  /** Failed tests an open ticket explained, so they did not count against the change. */
  expectedFailures: number;
  /** test_failure_rate and flaky_test_rate: over the tests that ran. Null when none ran. */
  testFailureRate: number | null;
  flakyTestRate: number | null;
  /** qa_rework_rate: reworks QA sent back, per QA item. */
  reworks: number;
  reworkRate: number | null;
  /** The most unstable tests first. */
  flaky: Array<{ test: string; runs: number }>;
  expected: Array<{ test: string; issue: string; runs: number }>;
}

interface RunRow {
  project_id: string;
  work_item_id: string;
  total: number;
  failed: number;
  details: { flaky?: string[]; flaky_tests?: string[]; excused?: Array<{ test: string; issue: string }> };
}

/** The name of a flaky test as runs before WP-ADR-056 kept it: followed by which attempt failed. */
const nameOfFlaky = (entry: string): string => entry.replace(/ \(attempt \d+ failed at [\s\S]*$/, '');
const rate = (part: number, whole: number): number | null => (whole > 0 ? part / whole : null);
const MAX_LISTED = 15;

export async function qaStats(db: Queryable, filter: { since: Date; projectId?: string }): Promise<QaStats[]> {
  const runs = await db.query<RunRow>(
    `SELECT w.project_id, r.work_item_id, r.total, r.failed, r.details
     FROM qa_test_runs r JOIN work_items w ON w.id = r.work_item_id
     WHERE r.finished_at >= $1 AND ($2::text IS NULL OR w.project_id = $2)
     ORDER BY r.id`,
    [filter.since, filter.projectId ?? null],
  );
  const reworks = await db.query<{ project_id: string; n: number }>(
    `SELECT c.project_id, count(*)::int AS n
     FROM work_items c JOIN work_items p ON p.id = c.parent_id
     WHERE c.type = 'rework' AND p.type = 'qa' AND c.created_at >= $1 AND ($2::text IS NULL OR c.project_id = $2)
     GROUP BY c.project_id`,
    [filter.since, filter.projectId ?? null],
  );
  const reworksOf = new Map(reworks.rows.map((row) => [row.project_id, row.n]));

  const byProject = new Map<string, { stats: QaStats; items: Set<string>; flaky: Map<string, number>; expected: Map<string, { issue: string; runs: number }> }>();
  for (const row of runs.rows) {
    const entry = byProject.get(row.project_id) ?? {
      stats: { projectId: row.project_id, runs: 0, items: 0, tests: 0, failedTests: 0, flakyTests: 0, expectedFailures: 0, testFailureRate: null, flakyTestRate: null, reworks: 0, reworkRate: null, flaky: [], expected: [] },
      items: new Set<string>(),
      flaky: new Map<string, number>(),
      expected: new Map<string, { issue: string; runs: number }>(),
    };
    byProject.set(row.project_id, entry);
    const flaky = row.details.flaky_tests ?? (row.details.flaky ?? []).map(nameOfFlaky);
    const excused = row.details.excused ?? [];
    entry.stats.runs++;
    entry.stats.tests += row.total;
    entry.stats.failedTests += row.failed;
    entry.stats.flakyTests += flaky.length;
    entry.stats.expectedFailures += excused.length;
    entry.items.add(row.work_item_id);
    for (const test of flaky) entry.flaky.set(test, (entry.flaky.get(test) ?? 0) + 1);
    for (const { test, issue } of excused) entry.expected.set(test, { issue, runs: (entry.expected.get(test)?.runs ?? 0) + 1 });
  }

  return [...byProject.values()]
    .map(({ stats, items, flaky, expected }) => {
      const sent = reworksOf.get(stats.projectId) ?? 0;
      return {
        ...stats,
        items: items.size,
        testFailureRate: rate(stats.failedTests, stats.tests),
        flakyTestRate: rate(stats.flakyTests, stats.tests),
        reworks: sent,
        reworkRate: rate(sent, items.size),
        flaky: [...flaky].map(([test, count]) => ({ test, runs: count })).sort((a, b) => b.runs - a.runs || a.test.localeCompare(b.test)).slice(0, MAX_LISTED),
        expected: [...expected].map(([test, value]) => ({ test, ...value })).sort((a, b) => b.runs - a.runs || a.test.localeCompare(b.test)).slice(0, MAX_LISTED),
      };
    })
    .sort((a, b) => a.projectId.localeCompare(b.projectId));
}

/** 0.024 as "2.4 %". */
export function percent(value: number | null): string {
  return value === null ? 'n/a' : `${(value * 100).toFixed(value > 0 && value < 0.1 ? 1 : 0)} %`;
}

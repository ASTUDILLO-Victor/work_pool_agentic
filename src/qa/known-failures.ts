// Expected failures (WORK-POOL-AGENT.md section 7.4; WP-ADR-056). A failed test whose ticket is still
// open in the team's tracker is a failure the team already knows about: it does not fail the change.
// Three things must hold, and the harness checks each one itself:
//
// - the test has a ticket: one the harness created or found (WP-ADR-031), or one a person linked;
// - the tracker says, now, that the ticket is open. A closed ticket means the bug was fixed, so the
//   test must pass again; a tracker that does not answer excuses nothing;
// - the smoke of the run passed, so the failure can be told apart from an application that is down.
//
// Nothing here can make a failure disappear: an excused failure stays in the evidence and caps the
// verdict at PASSED_WITH_WARNINGS, which a person reads before deciding.
import type { Queryable } from '../db/pool.ts';
import type { Project } from '../projects.ts';
import { knownIssueOfTest, testKey, trackerFor, type TrackerFactory } from '../tickets.ts';
import type { TrackerAdapter } from '../tracker/types.ts';
import type { SuiteResult, TestOutcome } from './adapters.ts';

export interface ExcusedFailure {
  test: string;
  issue: string;
  url: string;
}

export interface KnownFailures {
  /** Failures the verdict does not count against the change. */
  excused: ExcusedFailure[];
  /** Why a failure that has a ticket counts all the same. */
  notes: string[];
}

export const NO_KNOWN_FAILURES: KnownFailures = { excused: [], notes: [] };

const same = (a: string, b: string): boolean => a.trim().toLowerCase() === b.trim().toLowerCase();

export function isSmoke(test: TestOutcome, marks: string[]): boolean {
  return marks.some((mark) => test.name.toLowerCase().includes(mark.trim().toLowerCase()) || (test.tags ?? []).some((tag) => same(tag, mark)));
}

/**
 * Whether the smoke of the run passed. With marks in the profile, the smoke is the tests they name:
 * at least one ran and every one passed. Without marks it is the rest of the run: at least one other
 * test passed (any other failure fails the change on its own).
 */
export function smokeOf(marks: string[] | undefined, suite: Pick<SuiteResult, 'tests' | 'passed'>): { passed: boolean; reason: string } {
  if (!marks || marks.length === 0) {
    return suite.passed > 0 ? { passed: true, reason: `${suite.passed} other test(s) of the run passed` } : { passed: false, reason: 'no other test of the run passed' };
  }
  if (!suite.tests) return { passed: false, reason: 'the runner does not report its tests one by one, so the smoke tests cannot be told apart' };
  const smoke = suite.tests.filter((test) => isSmoke(test, marks));
  if (smoke.length === 0) return { passed: false, reason: `no smoke test ran (qa.smoke: ${marks.join(', ')})` };
  const broken = smoke.filter((test) => test.outcome !== 'passed');
  if (broken.length > 0) return { passed: false, reason: `the smoke did not pass: "${broken[0]!.name}" ${broken[0]!.outcome === 'failed' ? 'failed' : `was ${broken[0]!.outcome}`}${broken.length > 1 ? ` and ${broken.length - 1} more` : ''}` };
  return { passed: true, reason: `the ${smoke.length} smoke test(s) passed` };
}

/**
 * The failures of a run that an open ticket explains. Never throws: whatever cannot be shown (no
 * tracker, no answer, a closed ticket, no smoke) leaves the failure as one that counts.
 */
export async function expectedFailures(db: Queryable, project: Project, suite: SuiteResult, trackers: TrackerFactory = trackerFor): Promise<KnownFailures> {
  const tracker = project.profile.tracker;
  if (!tracker || suite.failures.length === 0) return NO_KNOWN_FAILURES;
  const linked: ExcusedFailure[] = [];
  try {
    for (const failure of suite.failures) {
      const known = await knownIssueOfTest(db, project.id, testKey(project.id, failure.name));
      if (known) linked.push({ test: failure.name, issue: known.issue, url: known.url });
    }
  } catch (error) {
    return { excused: [], notes: [`the tickets of the failed tests could not be read (${(error as Error).message}): every failure counts`] };
  }
  if (linked.length === 0) return NO_KNOWN_FAILURES;

  const notes: string[] = [];
  const state = new Map<string, 'open' | string>();
  let adapter: TrackerAdapter | null = null;
  try {
    adapter = trackers(tracker);
  } catch (error) {
    notes.push(`${tracker.kind} could not be asked whether the tickets are still open (${(error as Error).message}): their failures count`);
  }
  for (const issue of new Set(linked.map((entry) => entry.issue))) {
    if (!adapter) break;
    try {
      const found = await adapter.status(issue);
      state.set(issue, !found ? `${tracker.kind} has no issue ${issue} now` : found.closed ? `its ticket ${issue} is ${found.status} (closed), so the test must pass again` : 'open');
    } catch (error) {
      state.set(issue, `${tracker.kind} did not answer about ${issue} (${(error as Error).message.slice(0, 200)})`);
    }
  }
  const open = linked.filter((entry) => state.get(entry.issue) === 'open');
  for (const entry of linked) {
    const why = state.get(entry.issue);
    if (why !== undefined && why !== 'open') notes.push(`QA test "${entry.test}" counts as a failure: ${why}`);
  }
  if (open.length === 0) return { excused: [], notes };

  const smoke = smokeOf(project.profile.qa?.smoke, suite);
  if (!smoke.passed) {
    return { excused: [], notes: [...notes, `${open.length} failure(s) with an open ticket (${[...new Set(open.map((entry) => entry.issue))].join(', ')}) count all the same: ${smoke.reason}`] };
  }
  return { excused: open, notes };
}

/** The run as the verdict and the Lead read it: without the failures an open ticket explains. */
export function withoutExcused(suite: SuiteResult, excused: ExcusedFailure[]): SuiteResult {
  if (excused.length === 0) return suite;
  const names = new Set(excused.map((entry) => entry.test));
  const failures = suite.failures.filter((failure) => !names.has(failure.name));
  return { ...suite, failures, failed: Math.max(0, suite.failed - (suite.failures.length - failures.length)) };
}

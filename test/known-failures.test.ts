// Expected failures and unstable tests (WORK-POOL-AGENT.md section 7.4; WP-ADR-056). A failed test
// whose ticket is open does not fail the change, as long as the smoke of the run passed; a closed
// ticket, a tracker that does not answer or a smoke that failed leaves the failure counting. The
// tracker is an object of the test: what it says of each issue is what each test sets.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { after, afterEach, before, beforeEach, describe, test } from 'node:test';
import type { Pool } from '../src/db/pool.ts';
import { verifyChain, type Actor } from '../src/events.ts';
import { git } from '../src/git.ts';
import { ticketOf, type Subject } from '../src/handlers/followups.ts';
import { handleQa } from '../src/handlers/qa.ts';
import { deriveQaVerdict } from '../src/handlers/verdicts.ts';
import { profileProblems } from '../src/profile-file.ts';
import { upsertProject, type QaProfile } from '../src/projects.ts';
import { FakeProvider } from '../src/provider/fake.ts';
import { smokeProblems, type DeployAdapter, type DeployResult, type FailedTest, type SuiteAdapter, type SuiteResult, type TestOutcome, type Verification } from '../src/qa/adapters.ts';
import { expectedFailures, smokeOf, withoutExcused } from '../src/qa/known-failures.ts';
import { upsertResource } from '../src/qa/resources.ts';
import { percent, qaStats } from '../src/qa/stats.ts';
import { cucumberArguments, parseCucumberMessages } from '../src/qa/suite-k0lmena.ts';
import { parseJunit } from '../src/qa/suite-node-test.ts';
import { claimNext, getWorkItem, listItems, submit, type WorkItem, type WorkItemEnvelope } from '../src/queue.ts';
import { knownIssueOfTest, knownTests, linkTestToIssue, testKey, unlinkTest, type TrackerFactory } from '../src/tickets.ts';
import type { TrackerAdapter, TrackerIssue, TrackerProfile } from '../src/tracker/types.ts';
import { openTestPool, resetTables } from './helpers/db.ts';
import { context, makeProject, type TestProject } from './helpers/project.ts';

let pool: Pool;
let project: TestProject;
const RESOURCE = 'qa-known';
const person: Actor = { kind: 'human', id: 'owner' };
const TRACKER: TrackerProfile = { kind: 'redmine', url: 'https://tracker.example.com', project: 'shop', issueType: 1 };

const ROUNDING: FailedTest = { name: 'The total rounds half up', message: 'Expected 16.99, got 16.98' };
const LABELS: FailedTest = { name: 'A label keeps its accents', message: 'Expected "año", got "ano"' };

/** A tracker that answers what the test says of each issue, and counts how often it was asked. */
class FakeTracker implements TrackerAdapter {
  readonly kind = 'redmine';
  readonly issues = new Map<string, { closed: boolean }>([['101', { closed: false }]]);
  down = false;
  asked = 0;
  async status(id: string): Promise<TrackerIssue | null> {
    this.asked++;
    if (this.down) throw new Error('the tracker timed out');
    const issue = this.issues.get(id);
    return issue ? { id, url: `https://tracker.example.com/issues/${id}`, subject: 'Totals lose one cent', status: issue.closed ? 'Closed' : 'In progress', closed: issue.closed } : null;
  }
  async search(): Promise<TrackerIssue[]> {
    return [];
  }
  async create(): Promise<never> {
    throw new Error('these tests create no issue');
  }
  async probe(): Promise<never> {
    throw new Error('these tests probe nothing');
  }
}

let tracker: FakeTracker;
const trackers: TrackerFactory = () => tracker;

class FakeDeploy implements DeployAdapter {
  readonly name = 'fake-deploy';
  async deploy(): Promise<DeployResult> {
    return { ok: true, durationMs: 1, outputTail: '' };
  }
  async verify(_: unknown, commit: string): Promise<Verification> {
    return { ready: true, level: 'MACHINE_VERIFIED', reportedCommit: commit, version: { commit } };
  }
  async healthy(): Promise<boolean> {
    return true;
  }
  async logs(): Promise<string> {
    return 'app: started';
  }
}

class FailingSuite implements SuiteAdapter {
  readonly name = 'fake-suite';
  private readonly result: Partial<SuiteResult>;
  constructor(failures: FailedTest[], extra: Partial<SuiteResult> = {}) {
    this.result = { exitCode: failures.length ? 1 : 0, total: 5, passed: 5 - failures.length, failed: failures.length, failures, ...extra };
  }
  async run(): Promise<SuiteResult> {
    return { exitCode: 0, total: 5, passed: 5, failed: 0, skipped: 0, failures: [], reports: [], output: 'ran', durationMs: 1, ...this.result };
  }
}

const qaProfile = (extra: Partial<QaProfile> = {}): QaProfile => ({
  suite: { kind: 'node-test', repo: 'unused', ref: 'pinned-ref' },
  environment: { resourceId: RESOURCE, composeFile: 'compose.qa.yaml', port: 1, readyPath: '/health/ready', versionPath: '/version', readyTimeoutSeconds: 1 },
  ...extra,
});

before(async () => {
  pool = await openTestPool();
});
after(async () => {
  await pool.end();
});

describe('expected failures in the QA flow', () => {
  beforeEach(async () => {
    await resetTables(pool);
    tracker = new FakeTracker();
    project = await makeProject(pool, 'demo', { qa: qaProfile(), tracker: TRACKER });
    await upsertResource(pool, { id: RESOURCE, projectId: 'demo', url: 'http://fake', baselineSha: null }, new Date());
  });
  afterEach(() => project.cleanup());

  function qaEnvelope(id: string): WorkItemEnvelope {
    const commit = git(project.repo, 'rev-parse', 'main');
    const subject: Subject = { repo: project.repo, branch: 'main', base: commit, commit, diff_sha256: '0'.repeat(64) };
    return {
      id, type: 'qa', pool: 'qa', project_id: 'demo', risk: 'R1', idempotency_key: `demo:qa:${id}`,
      goal: 'Totals to the cent', inputs: [{ kind: 'commit', ...subject }], scope: { allow: ['src/**'] },
      requires: ['docker', 'git'], deliverable: { kind: 'verdict' }, budget: { minutes_max: 30, on_exceed: 'abort' },
      resource_id: RESOURCE, subject, checks: [{ command: 'node', args: ['--test'] }],
    };
  }

  async function runQa(id: string, suite: SuiteAdapter, provider = new FakeProvider(() => ({ status: 'error', envelope: null }))): Promise<{ item: WorkItem; next: WorkItem; payload: Record<string, any>; provider: FakeProvider }> {
    await submit(pool, qaEnvelope(id), new Date());
    const claimed = await claimNext(pool, { workerId: 'test-worker', capabilities: ['docker', 'git'], pools: ['qa'], ttlSeconds: 120, now: new Date() });
    assert.ok(claimed);
    await handleQa({ ...context(pool, provider, project.dataDir), trackers, qa: { deploy: new FakeDeploy(), suites: { 'node-test': suite } } }, claimed.item, claimed.lease);
    const item = (await getWorkItem(pool, id))!;
    // What the verdict set in motion; a run of the base may also leave the draft of a ticket, which is not it.
    const next = (await listItems(pool, { rootId: id })).find((child) => child.parentId === id && !ticketOf(child))!;
    const { rows } = await pool.query<{ payload: Record<string, any> }>("SELECT payload FROM events WHERE work_item_id = $1 AND type = 'work_item.completed'", [id]);
    return { item, next, payload: rows[0]!.payload, provider };
  }

  const link = (test = ROUNDING.name, issue = '101') => linkTestToIssue(pool, { projectId: 'demo', test, issue, note: 'reported by the team last week' }, new Date(), person, trackers);

  test('a failure whose ticket is open does not fail the change: the run passes with a warning that names the ticket', async () => {
    await link();
    const { item, next, payload, provider } = await runQa('QA-1', new FailingSuite([ROUNDING]));

    assert.equal(item.verdict, 'PASSED_WITH_WARNINGS');
    assert.equal(item.status, 'completed');
    assert.deepEqual(payload.reasons, ['QA test "The total rounds half up" failed as its open ticket 101 says (https://tracker.example.com/issues/101): an expected failure, not counted against the change']);
    assert.deepEqual(payload.expected_failures, [{ test: ROUNDING.name, issue: '101', url: 'https://tracker.example.com/issues/101' }]);
    assert.equal(next.type, 'approval', 'the person reads the warning before deciding; nobody is sent to rework');
    assert.match(String(next.envelope.note), /QA PASSED_WITH_WARNINGS: QA test "The total rounds half up" failed as its open ticket 101 says/);
    assert.equal(provider.requests.length, 0, 'nothing to classify: the Lead does not run');

    // It is written down everywhere a person would look: the ledger, the run and the evidence.
    const { rows: excused } = await pool.query<{ payload: { excused: unknown[] } }>("SELECT payload FROM events WHERE type = 'qa.failures_excused'");
    assert.equal(excused[0]!.payload.excused.length, 1);
    const { rows: runs } = await pool.query<{ failed: number; details: { excused: unknown[]; failures: unknown[] } }>('SELECT failed, details FROM qa_test_runs');
    assert.equal(runs[0]!.failed, 1, 'the run keeps the failure as the suite reported it');
    assert.equal(runs[0]!.details.excused.length, 1);
    const verdict = JSON.parse(fs.readFileSync(path.join(project.dataDir, 'evidence', 'QA-1', 'verdict.json'), 'utf8'));
    assert.deepEqual(verdict.expectedFailures, payload.expected_failures);
    assert.equal((await verifyChain(pool)).ok, true);
  });

  test('a closed ticket means the bug was fixed: the test must pass again, and a run that fails it fails', async () => {
    await link();
    tracker.issues.get('101')!.closed = true;
    const { item, next, payload } = await runQa('QA-1', new FailingSuite([ROUNDING]));
    assert.equal(item.verdict, 'FAILED');
    assert.equal(payload.expected_failures, undefined);
    assert.equal(next.type, 'rework');
    assert.ok((next.envelope.prior_findings as string[]).some((finding) => finding === 'QA test "The total rounds half up" counts as a failure: its ticket 101 is Closed (closed), so the test must pass again'));
  });

  test('a tracker that does not answer, or no longer has the issue, excuses nothing', async () => {
    await link();
    tracker.down = true;
    const unreachable = await runQa('QA-1', new FailingSuite([ROUNDING]));
    assert.equal(unreachable.item.verdict, 'FAILED');
    assert.ok((unreachable.next.envelope.prior_findings as string[]).some((finding) => /redmine did not answer about 101 \(the tracker timed out\)/.test(finding)));

    tracker.down = false;
    tracker.issues.delete('101');
    const gone = await runQa('QA-2', new FailingSuite([ROUNDING]));
    assert.equal(gone.item.verdict, 'FAILED');
    assert.ok((gone.next.envelope.prior_findings as string[]).some((finding) => /redmine has no issue 101 now/.test(finding)));
  });

  test('another failure fails the run; the expected one stays out of the reasons, the contract and the Lead\'s list', async () => {
    await link();
    const lead = new FakeProvider(() => ({ envelope: { status: 'complete', confidence: 'high', validation: 'fail', summary: 'Classified.', deliverables: [], limits: ['read only'], findings: [{ severity: 'high', location: LABELS.name, description: 'product: slugify drops the ñ (src/slugify.js:2)' }] } }));
    const { item, next, payload } = await runQa('QA-1', new FailingSuite([ROUNDING, LABELS]), lead);

    assert.equal(item.verdict, 'FAILED');
    assert.deepEqual(payload.reasons, ['QA test "A label keeps its accents" failed: Expected "año", got "ano"']);
    assert.deepEqual(payload.expected_failures, [{ test: ROUNDING.name, issue: '101', url: 'https://tracker.example.com/issues/101' }]);
    assert.equal(next.type, 'rework');
    assert.deepEqual(next.envelope.contract, payload.reasons, 'the developer is not asked to fix the bug the team already has');
    assert.ok((next.envelope.prior_findings as string[]).includes('Not part of this rework: QA test "The total rounds half up" is an expected failure (open ticket 101)'));
    assert.equal(lead.requests.length, 1);
    assert.match(lead.requests[0]!.prompt, /Failing tests \(1\):\n1\. A label keeps its accents/);
    assert.equal(lead.requests[0]!.prompt.includes(ROUNDING.name), false);
  });

  test('the smoke of the run must pass: with marks in the profile, the tests they name; a smoke test is never excused', async () => {
    await upsertProject(pool, 'demo', { ...project.profile, qa: qaProfile({ smoke: ['@smoke'] }), tracker: TRACKER }, new Date());
    await link();
    const outcomes = (smoke: TestOutcome['outcome']): TestOutcome[] => [
      { name: 'The shop answers', outcome: smoke, tags: ['@smoke', '@api'] },
      { name: ROUNDING.name, outcome: 'failed', tags: ['@prices'] },
      { name: 'A label keeps its accents', outcome: 'passed' },
    ];

    const healthy = await runQa('QA-1', new FailingSuite([ROUNDING], { total: 3, passed: 2, tests: outcomes('passed') }));
    assert.equal(healthy.item.verdict, 'PASSED_WITH_WARNINGS');

    // No smoke test ran: the failure cannot be told apart from an application that is down.
    const unmarked = await runQa('QA-2', new FailingSuite([ROUNDING], { total: 2, passed: 1, tests: outcomes('passed').slice(1) }));
    assert.equal(unmarked.item.verdict, 'FAILED');
    assert.ok((unmarked.next.envelope.prior_findings as string[]).some((finding) => finding === '1 failure(s) with an open ticket (101) count all the same: no smoke test ran (qa.smoke: @smoke)'));

    // A runner that does not list its tests cannot show its smoke either.
    const blind = await runQa('QA-3', new FailingSuite([ROUNDING]));
    assert.equal(blind.item.verdict, 'FAILED');
    assert.ok((blind.next.envelope.prior_findings as string[]).some((finding) => /the runner does not report its tests one by one/.test(finding)));

    // The smoke test itself has an open ticket: it is still the smoke, and it failed.
    const SMOKE: FailedTest = { name: 'The shop answers', message: 'connect ECONNREFUSED' };
    await link(SMOKE.name, '101');
    const down = await runQa('QA-4', new FailingSuite([SMOKE, ROUNDING], { total: 3, passed: 1, tests: outcomes('failed') }));
    assert.equal(down.item.verdict, 'FAILED');
    assert.equal(down.payload.expected_failures, undefined);
    assert.equal(down.payload.reasons.length, 2, 'both failures count');
  });

  test('without marks, the rest of the run is the smoke: a run where nothing else passed excuses nothing', async () => {
    await link();
    const { item } = await runQa('QA-1', new FailingSuite([ROUNDING], { total: 1, passed: 0 }));
    assert.equal(item.verdict, 'FAILED');
  });

  test('a suite that did not finish is never explained by an expected failure', async () => {
    await link();
    const { item, payload } = await runQa('QA-1', new FailingSuite([ROUNDING], { exitCode: null }));
    assert.equal(item.verdict, 'FAILED');
    assert.deepEqual(payload.reasons, ['the suite exited with null']);
  });

  test('a person links a test to an open issue, sees what is linked and takes a link back', async () => {
    const linked = await link();
    assert.equal(linked.issue.status, 'In progress');
    assert.equal(linked.replaced, null);
    assert.deepEqual(await knownIssueOfTest(pool, 'demo', testKey('demo', '  the TOTAL rounds half up ')), { issue: '101', url: 'https://tracker.example.com/issues/101', approval: null }, 'a test is named whatever its capitals and spaces');
    assert.deepEqual((await knownTests(pool, 'demo')).map((entry) => [entry.test, entry.issue]), [[ROUNDING.name, '101']]);

    tracker.issues.set('102', { closed: true });
    await assert.rejects(link(LABELS.name, '102'), /102 is Closed \(closed\): a closed issue does not explain a failing test/);
    await assert.rejects(link(LABELS.name, '999'), /redmine has no issue 999/);
    await assert.rejects(link('  ', '101'), /needs --test/);

    await assert.rejects(unlinkTest(pool, 'demo', ROUNDING.name, ' ', new Date(), person), /needs --note/);
    await assert.rejects(unlinkTest(pool, 'demo', LABELS.name, 'never linked', new Date(), person), /has no ticket in project demo/);
    const taken = await unlinkTest(pool, 'demo', ROUNDING.name, 'it was another bug', new Date(), person);
    assert.equal(taken.issue, '101');
    assert.equal(await knownIssueOfTest(pool, 'demo', testKey('demo', ROUNDING.name)), null);
    assert.deepEqual(await knownTests(pool, 'demo'), []);
    const { item } = await runQa('QA-1', new FailingSuite([ROUNDING]));
    assert.equal(item.verdict, 'FAILED', 'unlinked, the failure counts again');

    const { rows } = await pool.query<{ type: string; actor_id: string }>("SELECT type, actor_id FROM events WHERE type LIKE 'tracker.issue_%' ORDER BY seq");
    assert.deepEqual(rows, [{ type: 'tracker.issue_linked', actor_id: 'owner' }, { type: 'tracker.issue_unlinked', actor_id: 'owner' }]);

    const { tracker: _, ...untracked } = project.profile;
    await upsertProject(pool, 'demo', { ...untracked, qa: qaProfile() }, new Date());
    await assert.rejects(link(), /declares no tracker/);
  });

  test('the tracker is not asked when no failed test has a ticket', async () => {
    const { item } = await runQa('QA-1', new FailingSuite([LABELS]));
    assert.equal(item.verdict, 'FAILED');
    assert.equal(tracker.asked, 0);
  });

  test('the rates of QA: failed, unstable and excused tests, and the reworks QA sends back', async () => {
    await link();
    await runQa('QA-1', new FailingSuite([ROUNDING])); // excused
    await runQa('QA-2', new FailingSuite([LABELS])); // fails: one rework
    await runQa('QA-3', new FailingSuite([], { flaky: ['The cart empties (attempt 1 failed at step "x": boom)'], tests: [{ name: 'The cart empties', outcome: 'passed', flaky: true }] }));
    // A run recorded before unstable tests were kept by name.
    await pool.query("INSERT INTO qa_test_runs (work_item_id, suite, suite_ref, exit_code, total, passed, failed, skipped, started_at, finished_at, details) VALUES ('QA-3', 'fake-suite', 'r', 0, 5, 5, 0, 0, now(), now(), $1)", [{ flaky: ['The cart empties (attempt 1 failed at step "y": late)'] }]);

    const [stats] = await qaStats(pool, { since: new Date(Date.now() - 3_600_000) });
    assert.deepEqual(
      { runs: stats!.runs, items: stats!.items, tests: stats!.tests, failed: stats!.failedTests, flaky: stats!.flakyTests, excused: stats!.expectedFailures, reworks: stats!.reworks },
      { runs: 4, items: 3, tests: 20, failed: 2, flaky: 2, excused: 1, reworks: 1 },
    );
    assert.equal(stats!.testFailureRate, 0.1);
    assert.equal(stats!.flakyTestRate, 0.1);
    assert.equal(stats!.reworkRate, 1 / 3);
    assert.deepEqual(stats!.flaky, [{ test: 'The cart empties', runs: 2 }]);
    assert.deepEqual(stats!.expected, [{ test: ROUNDING.name, issue: '101', runs: 1 }]);
    assert.deepEqual(await qaStats(pool, { since: new Date(Date.now() + 60_000) }), [], 'nothing in a window that has not started');
    assert.deepEqual(await qaStats(pool, { since: new Date(0), projectId: 'another' }), []);
  });
});

describe('expected failure rules', () => {
  const base = { deployOk: true, ready: true, level: 'MACHINE_VERIFIED' as const, healthyAfter: true };
  const failing = (failures: FailedTest[], extra: Partial<SuiteResult> = {}) => ({ exitCode: 1, total: 4, failed: failures.length, failures, ...extra });
  const excused = [{ test: ROUNDING.name, issue: '101', url: '' }];

  test('the verdict: excused failures warn, any other failure fails, and what blocks still blocks', () => {
    assert.equal(deriveQaVerdict({ ...base, suite: failing([ROUNDING]), excused }).verdict, 'PASSED_WITH_WARNINGS');
    assert.deepEqual(deriveQaVerdict({ ...base, suite: failing([ROUNDING]), excused }).reasons, ['QA test "The total rounds half up" failed as its open ticket 101 says: an expected failure, not counted against the change']);
    assert.equal(deriveQaVerdict({ ...base, suite: failing([ROUNDING]) }).verdict, 'FAILED', 'nothing excused, nothing changes');
    assert.deepEqual(deriveQaVerdict({ ...base, suite: failing([ROUNDING, LABELS]), excused }).reasons, ['QA test "A label keeps its accents" failed: Expected "año", got "ano"']);
    assert.equal(deriveQaVerdict({ ...base, suite: failing([ROUNDING], { blocked: [{ name: 'x', message: 'undefined step: y' }] }), excused }).verdict, 'BLOCKED');
    assert.equal(deriveQaVerdict({ ...base, suite: failing([ROUNDING], { exitCode: null }), excused }).verdict, 'FAILED', 'a suite that did not finish');
    assert.equal(deriveQaVerdict({ ...base, healthyAfter: false, suite: failing([ROUNDING]), excused }).verdict, 'INFRA_FAILURE', 'an unhealthy environment comes first');
    // A count without its list (a runner that only counts) is never reduced by a name.
    assert.equal(deriveQaVerdict({ ...base, suite: { exitCode: 1, total: 4, failed: 2, failures: [] }, excused }).verdict, 'FAILED');
    // An excused name that did not fail excuses nothing, and does not warn.
    assert.equal(deriveQaVerdict({ ...base, suite: { exitCode: 0, total: 4, failed: 0, failures: [] }, excused }).verdict, 'PASSED');
  });

  test('the smoke: the marked tests when the profile marks some, the rest of the run when it does not', () => {
    const tests: TestOutcome[] = [{ name: 'Smoke: the shop answers', outcome: 'passed' }, { name: 'Checkout', outcome: 'passed', tags: ['@smoke'] }, { name: 'Totals', outcome: 'failed' }];
    assert.deepEqual(smokeOf(['@smoke'], { tests, passed: 2 }), { passed: true, reason: 'the 1 smoke test(s) passed' });
    assert.equal(smokeOf(['SMOKE:'], { tests, passed: 2 }).passed, true, 'by a text in the name, whatever its capitals');
    assert.equal(smokeOf(['@smoke', 'smoke:'], { tests: tests.map((entry) => ({ ...entry, outcome: 'passed' as const })), passed: 3 }).reason, 'the 2 smoke test(s) passed');
    assert.match(smokeOf(['@smoke'], { tests: [{ name: 'Checkout', outcome: 'blocked', tags: ['@smoke'] }], passed: 0 }).reason, /the smoke did not pass: "Checkout" was blocked/);
    assert.match(smokeOf(['@critical'], { tests, passed: 2 }).reason, /no smoke test ran \(qa\.smoke: @critical\)/);
    assert.match(smokeOf(['@smoke'], { passed: 2 }).reason, /does not report its tests one by one/);
    assert.deepEqual(smokeOf(undefined, { passed: 3 }), { passed: true, reason: '3 other test(s) of the run passed' });
    assert.equal(smokeOf([], { passed: 0 }).passed, false);
  });

  test('a run is read without its excused failures, and a project without a tracker has none', async () => {
    const suite: SuiteResult = { exitCode: 1, total: 4, passed: 2, failed: 2, skipped: 0, failures: [ROUNDING, LABELS], reports: [], output: '', durationMs: 1 };
    const read = withoutExcused(suite, excused);
    assert.deepEqual([read.failed, read.failures.map((failure) => failure.name), read.passed, read.total], [1, [LABELS.name], 2, 4]);
    assert.equal(withoutExcused(suite, []), suite);
    const untracked = { id: 'demo', profile: { repo: '', defaultBranch: 'main', context: '', dev: { checks: [], scopeAllow: [], scopeDeny: [], risk: 'R1' as const, effort: 'low' as const, budgetUsd: 1, timeoutMinutes: 1 }, review: { effort: 'low' as const, budgetUsd: 1, timeoutMinutes: 1 } } };
    assert.deepEqual(await expectedFailures(pool, untracked, suite, () => { throw new Error('must not be asked'); }), { excused: [], notes: [] });
  });

  test('a profile is told what is wrong with its smoke marks and its retries', () => {
    assert.deepEqual(smokeProblems(['@smoke', 'Smoke:']), []);
    assert.match(smokeProblems([])[0]!, /qa\.smoke is a list of texts/);
    assert.match(smokeProblems('@smoke')[0]!, /qa\.smoke is a list of texts/);
    assert.match(smokeProblems(['@smoke', ' '])[0]!, /qa\.smoke is a list of texts/);

    const profile = (suite: Record<string, unknown>, qa: Record<string, unknown> = {}) => ({
      id: 'demo',
      repository: { path: '/repo', branch: 'main' },
      context: 'A project.',
      dev: { checks: [{ command: 'node', args: ['--test'] }], scopeAllow: ['src/**'], scopeDeny: [], risk: 'R1', effort: 'low', budgetUsd: 1, timeoutMinutes: 10 },
      review: { effort: 'low', budgetUsd: 1, timeoutMinutes: 10 },
      qa: { suite: { repo: '/suite', ref: 'HEAD', ...suite }, environment: { resourceId: 'qa', composeFile: 'compose.yaml', port: 4000, readyPath: '/ready', versionPath: '/version', readyTimeoutSeconds: 60 }, ...qa },
    });
    assert.deepEqual(profileProblems(profile({ kind: 'k0lmena', profile: 'api', retries: 1 }, { smoke: ['@smoke'] })), []);
    assert.match(profileProblems(profile({ kind: 'k0lmena', profile: 'api', retries: 9 }))[0]!, /qa\.suite\.retries is a whole number from 0 to 5/);
    assert.match(profileProblems(profile({ kind: 'node-test', retries: 1 }))[0]!, /for a k0lmena suite/);
    assert.match(profileProblems(profile({ kind: 'node-test' }, { smoke: [] }))[0]!, /qa\.smoke is a list of texts/);
  });
});

describe('what each runner says of its tests', () => {
  test('node:test: every test case with how it ended', () => {
    const xml = '<testsuites><testcase name="adds"/><testcase name="rounds"><failure type="testCodeFailure" message="1 !== 2"></failure></testcase><testcase name="later"><skipped type="skipped" message="true"/></testcase></testsuites>';
    assert.deepEqual(parseJunit(xml).tests, [{ name: 'adds', outcome: 'passed' }, { name: 'rounds', outcome: 'failed' }, { name: 'later', outcome: 'skipped' }]);
  });

  test('Cucumber: every scenario with its tags, and the ones that passed only on a retry', () => {
    const lines = [
      { pickle: { id: 'p0', name: 'The shop answers', tags: [{ name: '@smoke', astNodeId: 'a' }], steps: [{ id: 's0', text: 'I ask' }] } },
      { pickle: { id: 'p1', name: 'The cart empties', steps: [{ id: 's1', text: 'I empty it' }] } },
      { testCase: { id: 't0', pickleId: 'p0', testSteps: [{ id: 't0s', pickleStepId: 's0' }] } },
      { testCase: { id: 't1', pickleId: 'p1', testSteps: [{ id: 't1s', pickleStepId: 's1' }] } },
      { testCaseStarted: { id: 'a0', testCaseId: 't0', attempt: 0 } },
      { testStepFinished: { testCaseStartedId: 'a0', testStepId: 't0s', testStepResult: { status: 'PASSED' } } },
      { testCaseFinished: { testCaseStartedId: 'a0' } },
      { testCaseStarted: { id: 'a1', testCaseId: 't1', attempt: 0 } },
      { testStepFinished: { testCaseStartedId: 'a1', testStepId: 't1s', testStepResult: { status: 'FAILED', message: 'boom' } } },
      { testCaseFinished: { testCaseStartedId: 'a1', willBeRetried: true } },
      { testCaseStarted: { id: 'a2', testCaseId: 't1', attempt: 1 } },
      { testStepFinished: { testCaseStartedId: 'a2', testStepId: 't1s', testStepResult: { status: 'PASSED' } } },
      { testCaseFinished: { testCaseStartedId: 'a2' } },
    ];
    const result = parseCucumberMessages(lines.map((line) => JSON.stringify(line)).join('\n'));
    assert.deepEqual(result.tests, [{ name: 'The shop answers', outcome: 'passed', tags: ['@smoke'] }, { name: 'The cart empties', outcome: 'passed', flaky: true }]);
    assert.equal(result.flaky!.length, 1);
  });

  test('the retries of the QA profile reach the Cucumber command line, where they win over the suite\'s own', () => {
    const suite = { kind: 'k0lmena' as const, repo: '/suite', ref: 'HEAD', profile: 'api' };
    assert.deepEqual(cucumberArguments('cucumber.js', suite), ['cucumber.js', '--profile', 'api', '--format', 'message:.harness/cucumber-messages.ndjson']);
    assert.deepEqual(cucumberArguments('cucumber.js', { ...suite, retries: 2 }).slice(-2), ['--retry', '2']);
    assert.deepEqual(cucumberArguments('cucumber.js', { ...suite, retries: 0 }).slice(-2), ['--retry', '0'], 'zero is a value: no scenario runs twice');
  });

  test('a rate reads as a percentage', () => {
    assert.deepEqual([percent(0.024), percent(0.5), percent(0), percent(null)], ['2.4 %', '50 %', '0 %', 'n/a']);
  });
});

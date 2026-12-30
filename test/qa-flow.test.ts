import assert from 'node:assert/strict';
import fs from 'node:fs';
import { after, afterEach, before, beforeEach, describe, test } from 'node:test';
import type { Pool } from '../src/db/pool.ts';
import { verifyChain } from '../src/events.ts';
import { git } from '../src/git.ts';
import type { Subject } from '../src/handlers/followups.ts';
import { handleQa } from '../src/handlers/qa.ts';
import { acquireLease } from '../src/leases.ts';
import { FakeProvider } from '../src/provider/fake.ts';
import type { DeployAdapter, DeployResult, Environment, SuiteAdapter, SuiteResult, Verification } from '../src/qa/adapters.ts';
import { verifyEvidence } from '../src/qa/evidence.ts';
import { getResource, upsertResource } from '../src/qa/resources.ts';
import { parseJunit } from '../src/qa/suite-node-test.ts';
import { claimNext, getWorkItem, listItems, submit, type WorkItem, type WorkItemEnvelope } from '../src/queue.ts';
import { openTestPool, resetTables } from './helpers/db.ts';
import { context, makeProject, type TestProject } from './helpers/project.ts';

let pool: Pool;
let project: TestProject;
const RESOURCE = 'qa-demo';
const BASELINE = 'baseline-0000';

before(async () => {
  pool = await openTestPool();
});
after(async () => {
  await pool.end();
});
beforeEach(async () => {
  await resetTables(pool);
  project = await makeProject(pool, 'demo', {
    qa: {
      suite: { kind: 'node-test', repo: 'unused', ref: 'pinned-ref' },
      environment: { resourceId: RESOURCE, composeFile: 'compose.qa.yaml', port: 1, readyPath: '/health/ready', versionPath: '/version', readyTimeoutSeconds: 1 },
    },
  });
  await upsertResource(pool, { id: RESOURCE, projectId: 'demo', url: 'http://fake', baselineSha: BASELINE }, new Date());
});
afterEach(() => project.cleanup());

type DeployBehavior = { failDeployOf?: string; misreport?: boolean; unhealthyAfter?: boolean; throwOnDeploy?: boolean };

class FakeDeploy implements DeployAdapter {
  readonly name = 'fake-deploy';
  readonly deployed: string[] = [];
  private readonly behavior: DeployBehavior;
  constructor(behavior: DeployBehavior = {}) {
    this.behavior = behavior;
  }
  async deploy(_: Environment, __: string, commit: string): Promise<DeployResult> {
    if (this.behavior.throwOnDeploy) throw new Error('docker exploded');
    this.deployed.push(commit);
    return { ok: this.behavior.failDeployOf !== commit, durationMs: 1, outputTail: '' };
  }
  async verify(_: Environment, commit: string): Promise<Verification> {
    const reported = this.behavior.misreport ? 'something-else' : commit;
    return { ready: true, level: reported === commit ? 'MACHINE_VERIFIED' : 'UNVERIFIED', reportedCommit: reported, version: { commit: reported } };
  }
  async healthy(): Promise<boolean> {
    return !this.behavior.unhealthyAfter;
  }
  async logs(): Promise<string> {
    return 'fake container logs';
  }
}

class FakeSuite implements SuiteAdapter {
  readonly name = 'fake-suite';
  private readonly result: Partial<SuiteResult>;
  constructor(result: Partial<SuiteResult> = {}) {
    this.result = result;
  }
  async run(): Promise<SuiteResult> {
    return { exitCode: 0, total: 3, passed: 3, failed: 0, skipped: 0, failures: [], reports: [{ name: 'junit.xml', kind: 'junit', content: '<testsuites/>' }], output: 'all good', durationMs: 1, ...this.result };
  }
}

function subject(): Subject {
  const commit = git(project.repo, 'rev-parse', 'main');
  return { repo: project.repo, branch: 'main', base: commit, commit, diff_sha256: '0'.repeat(64) };
}

function qaEnvelope(id: string): WorkItemEnvelope {
  return {
    id,
    type: 'qa',
    pool: 'qa',
    project_id: 'demo',
    risk: 'R1',
    idempotency_key: `demo:qa:${id}`,
    goal: 'Validate the change in the shared QA environment',
    inputs: [{ kind: 'commit', ...subject() }],
    scope: { allow: ['src/**'] },
    requires: ['docker', 'git'],
    deliverable: { kind: 'verdict' },
    budget: { minutes_max: 30, on_exceed: 'abort' },
    resource_id: RESOURCE,
    subject: subject(),
    checks: [{ command: 'node', args: ['--test'] }],
  };
}

const claimQa = () => claimNext(pool, { workerId: 'test-worker', capabilities: ['docker', 'git'], pools: ['qa'], ttlSeconds: 120, now: new Date() });

async function runQa(deploy: DeployAdapter, suite: SuiteAdapter, id = 'QA-1'): Promise<{ item: WorkItem; children: WorkItem[] }> {
  await submit(pool, qaEnvelope(id), new Date());
  const claimed = await claimQa();
  assert.ok(claimed);
  await handleQa({ ...context(pool, new FakeProvider(), project.dataDir), qa: { deploy, suites: { 'node-test': suite } } }, claimed.item, claimed.lease);
  const item = (await getWorkItem(pool, id))!;
  const children = (await listItems(pool, { rootId: id })).filter((i) => i.parentId === id);
  return { item, children };
}

describe('QA items', () => {
  test('a passing run leaves evidence, restores the baseline and asks the person for approval', async () => {
    const deploy = new FakeDeploy();
    const { item, children } = await runQa(deploy, new FakeSuite());
    assert.equal(item.verdict, 'PASSED');
    assert.deepEqual(deploy.deployed, [subject().commit, BASELINE], 'candidate first, then the baseline');

    const resource = await getResource(pool, RESOURCE);
    assert.equal(resource?.status, 'AVAILABLE');
    assert.equal(resource?.deployedSha, BASELINE);
    const { rows: leases } = await pool.query("SELECT status FROM leases WHERE kind = 'resource'");
    assert.deepEqual(leases.map((l) => l.status), ['released']);

    assert.equal(children[0]?.type, 'approval');
    assert.match(String(children[0]?.envelope.note), /QA passed .*3\/3 tests passed/);

    const evidenceDir = `${project.dataDir}/evidence/QA-1`;
    assert.deepEqual(verifyEvidence(evidenceDir), []);
    const { rows: artifacts } = await pool.query('SELECT count(*)::int AS n FROM artifacts');
    assert.equal(artifacts[0].n, 8, 'seven files, the data space of the run among them, and the manifest');
    const { rows: deployments } = await pool.query('SELECT purpose, verification_level FROM qa_deployments ORDER BY id');
    assert.deepEqual(deployments, [{ purpose: 'candidate', verification_level: 'MACHINE_VERIFIED' }, { purpose: 'restore', verification_level: 'MACHINE_VERIFIED' }]);
    assert.equal((await verifyChain(pool)).ok, true);

    // Every stage of the run is timed (QA.txt 14.3); a passing run has no failure analysis.
    const { rows: stages } = await pool.query<{ stage: string }>("SELECT stage FROM stage_timings WHERE work_item_id = 'QA-1' ORDER BY id");
    assert.deepEqual(
      stages.map((row) => row.stage).filter((stage) => stage !== 'total'),
      ['queue_wait', 'lease_acquisition', 'deployment', 'environment_readiness', 'test_checkout', 'test_execution', 'restore', 'evidence_collection'],
    );
  });

  test('tampering with the evidence is detected against the manifest', async () => {
    await runQa(new FakeDeploy(), new FakeSuite());
    const evidenceDir = `${project.dataDir}/evidence/QA-1`;
    fs.appendFileSync(`${evidenceDir}/suite-output.txt`, 'edited later');
    assert.deepEqual(verifyEvidence(evidenceDir), ['suite-output.txt']);
  });

  test('a version that does not match the commit blocks QA before any test runs', async () => {
    const { item, children } = await runQa(new FakeDeploy({ misreport: true }), new FakeSuite());
    assert.equal(item.verdict, 'BLOCKED');
    const { rows } = await pool.query('SELECT count(*)::int AS n FROM qa_test_runs');
    assert.equal(rows[0].n, 0);
    assert.equal(children[0]?.type, 'approval');
  });

  test('a failed deployment or an environment that dies during the tests is an infrastructure failure, tried again later', async () => {
    // An infrastructure failure is retried (WP-ADR-037): the first attempt waits, with its reason, instead of closing.
    const retryReasons = async (id: string) => (await pool.query("SELECT payload FROM events WHERE work_item_id = $1 AND type = 'work_item.retry_scheduled'", [id])).rows[0]?.payload.reasons as string[];
    const failedDeploy = await runQa(new FakeDeploy({ failDeployOf: subject().commit }), new FakeSuite(), 'QA-1');
    assert.equal(failedDeploy.item.status, 'retry_scheduled');
    assert.deepEqual(await retryReasons('QA-1'), ['the deployment of the candidate failed']);
    assert.deepEqual(failedDeploy.children, [], 'no rework and no approval yet');
    const unhealthy = await runQa(new FakeDeploy({ unhealthyAfter: true }), new FakeSuite({ failed: 2, passed: 1, exitCode: 1 }), 'QA-2');
    assert.equal(unhealthy.item.status, 'retry_scheduled', 'test failures are not blamed on the product when the environment is down');
    assert.match((await retryReasons('QA-2'))[0]!, /not healthy after the tests/);
  });

  test('failing tests on a healthy, verified environment send the change to rework with the failures', async () => {
    const suite = new FakeSuite({ exitCode: 1, passed: 2, failed: 1, failures: [{ name: '"Año 2026" becomes "ano-2026"', message: "Expected 'ano_2026'" }] });
    const { item, children } = await runQa(new FakeDeploy(), suite);
    assert.equal(item.verdict, 'FAILED');
    assert.equal(children[0]?.type, 'rework');
    const findings = children[0]?.envelope.prior_findings as string[];
    assert.ok(findings[0]?.includes('QA test "\\"Año 2026\\" becomes') || findings[0]?.includes('Año 2026'));
    assert.equal(children[0]?.envelope.base_ref, subject().commit);
  });

  test('when the baseline cannot be restored the environment is quarantined and no longer offered', async () => {
    const { item } = await runQa(new FakeDeploy({ failDeployOf: BASELINE }), new FakeSuite());
    assert.equal(item.verdict, 'PASSED', 'the verdict on the change stands');
    assert.equal((await getResource(pool, RESOURCE))?.status, 'QUARANTINED');

    await submit(pool, qaEnvelope('QA-2'), new Date());
    assert.equal(await claimQa(), null, 'a quarantined environment takes no more QA');
  });

  test('an aborted run quarantines the environment', async () => {
    await submit(pool, qaEnvelope('QA-1'), new Date());
    const claimed = await claimQa();
    assert.ok(claimed);
    await assert.rejects(
      handleQa({ ...context(pool, new FakeProvider(), project.dataDir), qa: { deploy: new FakeDeploy({ throwOnDeploy: true }), suites: { 'node-test': new FakeSuite() } } }, claimed.item, claimed.lease),
      /docker exploded/,
    );
    assert.equal((await getResource(pool, RESOURCE))?.status, 'QUARANTINED');
  });

  test('while the environment is leased, QA items are not offered', async () => {
    await acquireLease(pool, { kind: 'resource', targetId: RESOURCE, holder: { kind: 'human', id: 'operator' }, term: { maxUntil: new Date(Date.now() + 3_600_000) }, now: new Date() });
    await submit(pool, qaEnvelope('QA-1'), new Date());
    assert.equal(await claimQa(), null);
  });
});

test('parseJunit reads real node:test output, including a ">" inside an attribute', () => {
  const xml = [
    '<?xml version="1.0" encoding="utf-8"?>',
    '<testsuites>',
    '\t<testsuite name="group" time="0.002" disabled="0" errors="0" tests="2" failures="1" skipped="0" hostname="X">',
    '\t\t<testcase name="passes" time="0.0005" classname="test" file="C:\\t\\sample.test.js"/>',
    '\t\t<testcase name="fails with &amp;quot;quotes&amp;quot; &amp; &lt;tags>" time="0.0009" classname="test" file="C:\\t\\sample.test.js" failure="Expected values to be strictly equal:&#10;&#10;1 !== 2&#10;">',
    '\t\t\t<failure type="testCodeFailure" message="Expected values to be strictly equal:&#10;&#10;1 !== 2">',
    'Error [ERR_TEST_FAILURE]: at TestContext.&lt;anonymous> (file:///C:/t/sample.test.js:5:55)',
    '\t\t\t</failure>',
    '\t\t</testcase>',
    '\t</testsuite>',
    '\t<testcase name="top level skipped" time="0.001" classname="test" file="C:\\t\\sample.test.js">',
    '\t\t<skipped type="skipped" message="true"/>',
    '\t</testcase>',
    '</testsuites>',
  ].join('\n');
  const result = parseJunit(xml);
  assert.deepEqual({ total: result.total, passed: result.passed, failed: result.failed, skipped: result.skipped }, { total: 3, passed: 1, failed: 1, skipped: 1 });
  assert.equal(result.failures[0]?.name, 'fails with "quotes" & <tags>');
  assert.equal(result.failures[0]?.message, 'Expected values to be strictly equal:\n\n1 !== 2');
});

// The test data of a QA run (QA.txt section 7; WP-ADR-055): a data space per run, the project's own
// commands to prepare, remove and verify it, and an environment that is not offered again while
// nobody showed its data to be removed. The "application" is a folder the commands and the suite
// write to; the suite repository is a real one, because the commands run from its pinned commit.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, afterEach, before, beforeEach, describe, test } from 'node:test';
import type { Pool } from '../src/db/pool.ts';
import { verifyChain } from '../src/events.ts';
import { git } from '../src/git.ts';
import type { Subject } from '../src/handlers/followups.ts';
import { handleQa } from '../src/handlers/qa.ts';
import { deriveQaVerdict } from '../src/handlers/verdicts.ts';
import { profileProblems } from '../src/profile-file.ts';
import { upsertProject, type ProjectProfile, type QaProfile } from '../src/projects.ts';
import { FakeProvider } from '../src/provider/fake.ts';
import type { DeployAdapter, DeployResult, Environment, SuiteAdapter, SuiteProfile, SuiteResult, SuiteRunOptions, Verification } from '../src/qa/adapters.ts';
import { verifyEvidence } from '../src/qa/evidence.ts';
import { getResource, upsertResource } from '../src/qa/resources.ts';
import { k0lmenaEnvironment } from '../src/qa/suite-k0lmena.ts';
import { NodeTestSuiteAdapter } from '../src/qa/suite-node-test.ts';
import { listNamespaces, namespaceName, pendingNamespaces, testDataProblems, type TestDataSettings } from '../src/qa/test-data.ts';
import { claimNext, getWorkItem, listItems, submit, type WorkItem, type WorkItemEnvelope } from '../src/queue.ts';
import { recoverResource } from '../src/recovery.ts';
import { openTestPool, resetTables } from './helpers/db.ts';
import { context, makeProject, type TestProject } from './helpers/project.ts';

let pool: Pool;
let project: TestProject;
let suiteRepo: string;
let suiteRef: string;
/** Where the "application" keeps its records: one file per record, named after the data space that made it. */
let store: string;
const RESOURCE = 'qa-data';
const BASELINE = 'baseline-0000';

// The project's data commands, as they would live in its suite repository.
const DATA_SCRIPT = `import fs from 'node:fs';
import path from 'node:path';
const [mode, store, named] = process.argv.slice(2);
const space = process.env.QA_NAMESPACE;
if (!space || process.env.QA_DATA_STEP !== mode) { console.error('no data space, or the wrong step'); process.exit(9); }
if (named !== undefined && named !== '--space=' + space) { console.error('the argument does not name the space: ' + named); process.exit(8); }
fs.mkdirSync(store, { recursive: true });
const mine = () => fs.readdirSync(store).filter((name) => name.startsWith(space));
if (mode === 'prepare') {
  if (fs.existsSync(path.join(store, 'prepare-fails'))) { console.error('the fixture service refused the request'); process.exit(2); }
  fs.writeFileSync(path.join(store, space + '-user.json'), JSON.stringify({ item: process.env.QA_WORK_ITEM, environment: process.env.QA_ENVIRONMENT, url: process.env.APP_URL }));
} else if (mode === 'cleanup') {
  if (process.env.DATA_TOKEN) console.log('signed in with ' + process.env.DATA_TOKEN);
  if (fs.existsSync(path.join(store, 'cleanup-fails'))) { console.error('the application refused to delete'); process.exit(3); }
  for (const name of mine()) fs.rmSync(path.join(store, name));
} else if (mode === 'verify') {
  const left = mine();
  if (left.length > 0) { console.error('left behind: ' + left.join(', ')); process.exit(1); }
}
`;

const declared = (extra: Partial<TestDataSettings> = {}): TestDataSettings => ({
  prepare: { command: 'node', args: ['data.mjs', 'prepare', store, '--space=${NAMESPACE}'] },
  cleanup: { command: 'node', args: ['data.mjs', 'cleanup', store] },
  verify: { command: 'node', args: ['data.mjs', 'verify', store] },
  ...extra,
});

function qaProfile(testData?: TestDataSettings): QaProfile {
  return {
    suite: { kind: 'node-test', repo: suiteRepo, ref: suiteRef },
    environment: { resourceId: RESOURCE, composeFile: 'compose.qa.yaml', port: 1, readyPath: '/health/ready', versionPath: '/version', readyTimeoutSeconds: 1 },
    ...(testData ? { testData } : {}),
  };
}

async function reprofile(testData?: TestDataSettings): Promise<void> {
  const profile: ProjectProfile = { ...project.profile, qa: qaProfile(testData) };
  await upsertProject(pool, 'demo', profile, new Date());
}

before(async () => {
  pool = await openTestPool();
});
after(async () => {
  await pool.end();
});
beforeEach(async () => {
  await resetTables(pool);
  project = await makeProject(pool, 'demo');
  suiteRepo = path.join(project.dir, 'suite');
  store = path.join(project.dir, 'application');
  fs.mkdirSync(suiteRepo);
  fs.writeFileSync(path.join(suiteRepo, 'data.mjs'), DATA_SCRIPT);
  git(suiteRepo, 'init', '-q', '-b', 'main');
  git(suiteRepo, 'add', '-A');
  git(suiteRepo, 'commit', '-q', '-m', 'suite');
  suiteRef = git(suiteRepo, 'rev-parse', 'HEAD');
  await reprofile();
  await upsertResource(pool, { id: RESOURCE, projectId: 'demo', url: 'http://fake', baselineSha: BASELINE }, new Date());
});
afterEach(() => project.cleanup());

class FakeDeploy implements DeployAdapter {
  readonly name = 'fake-deploy';
  readonly deployed: string[] = [];
  private readonly unhealthy: boolean;
  constructor(unhealthy = false) {
    this.unhealthy = unhealthy;
  }
  async deploy(_: Environment, __: string, commit: string): Promise<DeployResult> {
    this.deployed.push(commit);
    return { ok: true, durationMs: 1, outputTail: '' };
  }
  async verify(_: Environment, commit: string): Promise<Verification> {
    return { ready: true, level: 'MACHINE_VERIFIED', reportedCommit: commit, version: { commit } };
  }
  async healthy(): Promise<boolean> {
    return !this.unhealthy;
  }
  async logs(): Promise<string> {
    return 'fake container logs';
  }
}

/** A suite whose tests create one record under the name of their data space. */
class DataSuite implements SuiteAdapter {
  readonly name = 'fake-suite';
  readonly runs: Array<Record<string, string>> = [];
  /** What the application held when the tests started. */
  found: string[] = [];
  private readonly crashes: boolean;
  constructor(crashes = false) {
    this.crashes = crashes;
  }
  async run(_: SuiteProfile, __: string, ___: string, options: SuiteRunOptions = {}): Promise<SuiteResult> {
    const env = options.env ?? {};
    this.runs.push(env);
    this.found = fs.existsSync(store) ? fs.readdirSync(store) : [];
    fs.mkdirSync(store, { recursive: true });
    fs.writeFileSync(path.join(store, `${env.QA_NAMESPACE}-order.json`), '{}');
    if (this.crashes) throw new Error('the runner crashed');
    return { exitCode: 0, total: 3, passed: 3, failed: 0, skipped: 0, failures: [], reports: [], output: 'all good', durationMs: 1 };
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

const records = (): string[] => (fs.existsSync(store) ? fs.readdirSync(store).sort() : []);
const testDataFile = (id: string) => JSON.parse(fs.readFileSync(path.join(project.dataDir, 'evidence', id, 'test-data.json'), 'utf8')) as { namespace: string; status: string; reason: string | null; steps: Array<{ step: string; ok: boolean; exitCode: number | null; outputTail: string; command: string }> };
const recover = (options: { force?: boolean; note?: string } = {}) => recoverResource(pool, RESOURCE, { person: 'owner', deploy: new FakeDeploy(), dataDir: project.dataDir, now: () => new Date(), ...options });

describe('the data space of a QA run', () => {
  test('every run gets a space of its own and its suite learns the name, even when the project declares nothing', async () => {
    const suite = new DataSuite();
    const first = await runQa(new FakeDeploy(), suite, 'QA-1');
    const second = await runQa(new FakeDeploy(), suite, 'QA-2');
    assert.equal(first.item.verdict, 'PASSED');
    assert.equal(second.item.verdict, 'PASSED');

    const [one, two] = suite.runs.map((env) => env.QA_NAMESPACE!);
    assert.match(one!, /^qa_[0-9a-f]{10}$/);
    assert.notEqual(one, two, 'no two runs share a space');
    assert.deepEqual(suite.runs.map((env) => [env.QA_WORK_ITEM, env.QA_ENVIRONMENT]), [['QA-1', RESOURCE], ['QA-2', RESOURCE]]);

    // Nothing declared: the harness cannot say what the runs left, and says so instead of guessing.
    const spaces = await listNamespaces(pool);
    assert.deepEqual(spaces.map((space) => [space.workItemId, space.status]).sort(), [['QA-1', 'unverified'], ['QA-2', 'unverified']]);
    assert.equal((await getResource(pool, RESOURCE))?.status, 'AVAILABLE', 'a project without a verification keeps its environment');
    const evidence = testDataFile('QA-1');
    assert.deepEqual([evidence.namespace, evidence.status, evidence.steps.length], [one, 'unverified', 0]);
    assert.match(evidence.reason!, /declares no verification/);
    assert.deepEqual(verifyEvidence(path.join(project.dataDir, 'evidence', 'QA-1')), []);
  });

  test('the project prepares the data, removes it and verifies it; each step is recorded and timed', async () => {
    await reprofile(declared());
    const suite = new DataSuite();
    const { item } = await runQa(new FakeDeploy(), suite);
    assert.equal(item.verdict, 'PASSED');
    const space = suite.runs[0]!.QA_NAMESPACE!;

    assert.deepEqual(suite.found, [`${space}-user.json`], 'the prepared record was there when the tests started');
    assert.deepEqual(records(), [], 'what the command and the tests created is gone');
    assert.deepEqual((await listNamespaces(pool)).map((entry) => [entry.id, entry.status]), [[space, 'clean']]);
    assert.equal((await getResource(pool, RESOURCE))?.status, 'AVAILABLE');

    const evidence = testDataFile('QA-1');
    assert.deepEqual(evidence.steps.map((step) => [step.step, step.ok, step.exitCode]), [['prepare', true, 0], ['cleanup', true, 0], ['verify', true, 0]]);
    assert.equal(evidence.steps[0]!.command, `node data.mjs prepare ${store} --space=\${NAMESPACE}`, 'the command as the profile writes it');

    const { rows: completed } = await pool.query<{ payload: { test_data: unknown } }>("SELECT payload FROM events WHERE work_item_id = 'QA-1' AND type = 'work_item.completed'");
    assert.deepEqual(completed[0]!.payload.test_data, { namespace: space, status: 'clean' });
    const { rows: events } = await pool.query<{ type: string; payload: { status?: string } }>("SELECT type, payload FROM events WHERE type LIKE 'test_data.%' ORDER BY seq");
    assert.deepEqual(events.map((event) => [event.type, event.payload.status ?? null]), [['test_data.namespace_opened', null], ['test_data.namespace_closed', 'clean']]);
    const { rows: stages } = await pool.query<{ stage: string }>("SELECT stage FROM stage_timings WHERE work_item_id = 'QA-1' ORDER BY id");
    assert.deepEqual(
      stages.map((row) => row.stage).filter((stage) => stage.startsWith('test_')),
      ['test_data_preparation', 'test_checkout', 'test_execution', 'test_data_cleanup'],
    );
    assert.equal(fs.existsSync(path.join(project.dataDir, 'qa', 'QA-1', 'data')), false, 'the checkout the commands ran from is given back');
    assert.equal((await verifyChain(pool)).ok, true);
  });

  test('data nobody showed to be removed quarantines the environment and leaves the verdict alone', async () => {
    await reprofile(declared());
    fs.mkdirSync(store, { recursive: true });
    fs.writeFileSync(path.join(store, 'cleanup-fails'), '');
    const deploy = new FakeDeploy();
    const suite = new DataSuite();
    const { item, children } = await runQa(deploy, suite);
    const space = suite.runs[0]!.QA_NAMESPACE!;

    assert.equal(item.verdict, 'PASSED', 'the change is judged by its tests, not by what the run left');
    assert.equal(children[0]?.type, 'approval');
    assert.deepEqual(deploy.deployed, [subject().commit, BASELINE], 'the baseline is restored all the same');

    const resource = await getResource(pool, RESOURCE);
    assert.equal(resource?.status, 'QUARANTINED');
    assert.equal(resource?.deployedSha, BASELINE);
    const { rows: notes } = await pool.query<{ note: string }>("SELECT payload->>'note' AS note FROM events WHERE resource_id = $1 AND type = 'resource.status' AND payload->>'status' = 'QUARANTINED'", [RESOURCE]);
    assert.match(notes[0]!.note, new RegExp(`the test data of QA QA-1 \\(${space}\\) was not verified as removed: the verification .* exited with 1, after the cleanup .* exited with 3`));
    const { rows: leases } = await pool.query<{ status: string; end_reason: string }>("SELECT status, end_reason FROM leases WHERE kind = 'resource'");
    assert.deepEqual(leases.map((lease) => [lease.status, lease.end_reason]), [['released', 'quarantined: test data not verified as removed']]);

    const evidence = testDataFile('QA-1');
    assert.equal(evidence.status, 'dirty');
    assert.match(evidence.steps.find((step) => step.step === 'verify')!.outputTail, new RegExp(`left behind: ${space}-order.json, ${space}-user.json`));
    assert.deepEqual((await pendingNamespaces(pool, RESOURCE)).map((entry) => [entry.id, entry.status]), [[space, 'dirty']]);

    await submit(pool, qaEnvelope('QA-2'), new Date());
    assert.equal(await claimQa(), null, 'no run inherits that data');
  });

  test('a recovery removes and verifies the data again before the environment is offered; on a person\'s word it is written off', async () => {
    await reprofile(declared());
    fs.mkdirSync(store, { recursive: true });
    fs.writeFileSync(path.join(store, 'cleanup-fails'), '');
    const suite = new DataSuite();
    await runQa(new FakeDeploy(), suite);
    const space = suite.runs[0]!.QA_NAMESPACE!;

    const refused = await recover();
    assert.equal(refused.ok, false);
    assert.match(refused.reasons[0]!, new RegExp(`the test data of ${space} \\(QA QA-1\\) is still there`));
    assert.equal((await getResource(pool, RESOURCE))?.status, 'QUARANTINED');

    // The person fixed what kept the application from deleting.
    fs.rmSync(path.join(store, 'cleanup-fails'));
    const recovered = await recover();
    assert.equal(recovered.ok, true);
    assert.deepEqual(records(), []);
    const [entry] = await listNamespaces(pool);
    assert.equal(entry!.status, 'clean');
    assert.equal((entry!.details.recovery as { by: string }).by, 'owner');
    assert.equal((await getResource(pool, RESOURCE))?.status, 'AVAILABLE');

    // Another run, another space left behind; this time the person answers for it.
    fs.writeFileSync(path.join(store, 'cleanup-fails'), '');
    await runQa(new FakeDeploy(), suite, 'QA-2');
    assert.equal((await getResource(pool, RESOURCE))?.status, 'QUARANTINED');
    await assert.rejects(recover({ force: true }), /--force needs --note/);
    const forced = await recover({ force: true, note: 'restored the database from last night' });
    assert.equal(forced.ok, true);
    const written = (await listNamespaces(pool, { workItemId: 'QA-2' }))[0]!;
    assert.equal(written.status, 'written_off');
    assert.match(String(written.details.reason), /released by owner without verification: restored the database/);
    assert.deepEqual(await pendingNamespaces(pool, RESOURCE), []);
    assert.equal((await verifyChain(pool)).ok, true);
  });

  test('data that cannot be prepared blocks the run before any test; an environment that stopped answering explains it instead', async () => {
    await reprofile(declared());
    fs.mkdirSync(store, { recursive: true });
    fs.writeFileSync(path.join(store, 'prepare-fails'), '');
    const suite = new DataSuite();
    const { item, children } = await runQa(new FakeDeploy(), suite);
    assert.equal(item.verdict, 'BLOCKED');
    assert.equal(suite.runs.length, 0, 'no test ran on data that is not there');
    assert.equal(children[0]?.type, 'approval');
    assert.match(String(children[0]?.envelope.note), /the test data of the run could not be prepared, so no test ran: .*exited with 2: the fixture service refused the request/);
    assert.equal((await listNamespaces(pool))[0]!.status, 'clean', 'whatever the failed command left was removed and verified');
    assert.equal((await getResource(pool, RESOURCE))?.status, 'AVAILABLE');

    const unhealthy = await runQa(new FakeDeploy(true), suite, 'QA-2');
    assert.equal(unhealthy.item.status, 'retry_scheduled', 'an infrastructure failure, tried again later');
    const { rows } = await pool.query<{ payload: { reasons: string[] } }>("SELECT payload FROM events WHERE work_item_id = 'QA-2' AND type = 'work_item.retry_scheduled'");
    assert.match(rows[0]!.payload.reasons[0]!, /the environment was not healthy when the test data was prepared/);
  });

  test('a run that stops halfway leaves its space dirty, and nothing runs on that environment', async () => {
    await reprofile(declared());
    await submit(pool, qaEnvelope('QA-1'), new Date());
    const claimed = await claimQa();
    assert.ok(claimed);
    const suite = new DataSuite(true);
    await assert.rejects(handleQa({ ...context(pool, new FakeProvider(), project.dataDir), qa: { deploy: new FakeDeploy(), suites: { 'node-test': suite } } }, claimed.item, claimed.lease), /the runner crashed/);
    assert.equal((await getResource(pool, RESOURCE))?.status, 'QUARANTINED');
    const [space] = await pendingNamespaces(pool, RESOURCE);
    assert.equal(space!.status, 'dirty');
    assert.match(String(space!.details.reason), /the run stopped before its test data was verified: the runner crashed/);
    assert.equal(fs.existsSync(path.join(project.dataDir, 'qa', 'QA-1', 'data')), false);
  });

  test('a run does not start on an environment that still holds data of another run', async () => {
    // The state a database edited by hand would leave: the environment offered, a space never settled.
    await submit(pool, qaEnvelope('QA-0'), new Date());
    await pool.query("UPDATE work_items SET status = 'completed' WHERE id = 'QA-0'");
    await pool.query("INSERT INTO qa_test_data_namespaces (id, work_item_id, project_id, resource_id, attempt, status, created_at) VALUES ('qa_0000000000', 'QA-0', 'demo', $1, 1, 'dirty', now())", [RESOURCE]);
    await submit(pool, qaEnvelope('QA-1'), new Date());
    const claimed = await claimQa();
    assert.ok(claimed);
    const suite = new DataSuite();
    await assert.rejects(
      handleQa({ ...context(pool, new FakeProvider(), project.dataDir), qa: { deploy: new FakeDeploy(), suites: { 'node-test': suite } } }, claimed.item, claimed.lease),
      /qa-data still holds test data nobody showed to be removed \(qa_0000000000 of QA-0\): recover the environment first/,
    );
    assert.equal(suite.runs.length, 0);
    assert.equal((await getResource(pool, RESOURCE))?.status, 'QUARANTINED');
  });

  test('a secret reaches the data commands by name, never the suite, and is not kept in the evidence', async () => {
    const secretFile = path.join(project.dir, 'data-token.txt');
    fs.writeFileSync(secretFile, 'made-up-token-4711\n');
    process.env.HARNESS_SECRET_DATA_TOKEN_FILE = secretFile;
    try {
      await reprofile(declared({ secrets: ['DATA_TOKEN'] }));
      const suite = new DataSuite();
      const { item } = await runQa(new FakeDeploy(), suite);
      assert.equal(item.verdict, 'PASSED');
      assert.equal(suite.runs[0]!.DATA_TOKEN, undefined, 'the tests get the name of the space, not the credentials of the cleanup');
      const cleanup = testDataFile('QA-1').steps.find((step) => step.step === 'cleanup')!;
      assert.equal(cleanup.outputTail, 'signed in with <DATA_TOKEN>');
      const kept = fs.readFileSync(path.join(project.dataDir, 'evidence', 'QA-1', 'test-data.json'), 'utf8');
      assert.equal(kept.includes('made-up-token-4711'), false);
      const { rows } = await pool.query<{ n: number }>("SELECT count(*)::int AS n FROM events WHERE payload::text LIKE '%made-up-token-4711%'");
      assert.equal(rows[0]!.n, 0);
    } finally {
      delete process.env.HARNESS_SECRET_DATA_TOKEN_FILE;
    }
  });

  test('a verification that cannot even start is a failed step, not a crash of the run', async () => {
    await reprofile({ verify: { command: 'no-such-program-of-the-harness-tests', args: [] } });
    const first = await runQa(new FakeDeploy(), new DataSuite(), 'QA-1');
    assert.equal(first.item.verdict, 'PASSED');
    assert.equal((await getResource(pool, RESOURCE))?.status, 'QUARANTINED', 'a verification that could not run verified nothing');
    assert.equal(testDataFile('QA-1').steps[0]!.exitCode, null);
    assert.match((await pendingNamespaces(pool, RESOURCE))[0]!.details.reason as string, /could not run/);
  });
});

describe('the data space reaches real suites', () => {
  test('node:test tests read QA_NAMESPACE', async () => {
    const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'harness-space-')));
    try {
      const repo = path.join(dir, 'suite');
      fs.mkdirSync(repo);
      fs.writeFileSync(path.join(repo, 'space.test.js'), "const test = require('node:test');\nconst assert = require('node:assert');\ntest('the run has a data space', () => assert.equal(process.env.QA_NAMESPACE, 'qa_abc'));\n");
      git(repo, 'init', '-q', '-b', 'main');
      git(repo, 'add', '-A');
      git(repo, 'commit', '-q', '-m', 'suite');
      const adapter = new NodeTestSuiteAdapter();
      const suite: SuiteProfile = { kind: 'node-test', repo, ref: git(repo, 'rev-parse', 'HEAD') };
      const withSpace = await adapter.run(suite, 'http://fake', path.join(dir, 'run-1'), { env: { QA_NAMESPACE: 'qa_abc' } });
      assert.deepEqual([withSpace.total, withSpace.passed], [1, 1]);
      const without = await adapter.run(suite, 'http://fake', path.join(dir, 'run-2'));
      assert.equal(without.failed, 1);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  test('k0lmena scenarios read it too, and it never replaces what the harness sets for the run', () => {
    const engine = fs.mkdtempSync(path.join(os.tmpdir(), 'harness-engine-'));
    try {
      const env = k0lmenaEnvironment(engine, engine, { kind: 'k0lmena', repo: engine, ref: 'HEAD', profile: 'api' }, 'http://under-test', { QA_NAMESPACE: 'qa_abc', BASEURL: 'http://elsewhere' });
      assert.equal(env.QA_NAMESPACE, 'qa_abc');
      assert.equal(env.BASEURL, 'http://under-test');
    } finally {
      fs.rmSync(engine, { recursive: true, force: true });
    }
  });
});

describe('test data rules', () => {
  test('the name of a space is the same for the same run and different for any other', () => {
    assert.equal(namespaceName('qa', 'env', 'WI-1', 7), namespaceName('qa', 'env', 'WI-1', 7));
    const names = new Set([namespaceName('qa', 'env', 'WI-1', 7), namespaceName('qa', 'env', 'WI-1', 8), namespaceName('qa', 'env', 'WI-2', 7), namespaceName('qa', 'other', 'WI-1', 7)]);
    assert.equal(names.size, 4);
    assert.match(namespaceName('shop', 'env', 'WI-1', 7), /^shop_[0-9a-f]{10}$/);
  });

  test('a profile is told what is wrong with its testData', () => {
    assert.deepEqual(testDataProblems({ prefix: 'qa1', verify: { command: 'node', args: ['verify.mjs'], timeoutMinutes: 5 }, secrets: ['DB_PASSWORD'] }), []);
    assert.deepEqual(testDataProblems({}), [], 'nothing declared is valid: the run only gets its space');
    assert.match(testDataProblems('yes')[0]!, /qa\.testData is an object/);
    assert.match(testDataProblems({ prefix: 'QA_Team' })[0]!, /prefix starts with a lowercase letter/);
    assert.match(testDataProblems({ cleanup: { command: 'node', args: [] } })[0]!, /cleanup needs qa\.testData\.verify/);
    assert.match(testDataProblems({ verify: { command: 'node' } })[0]!, /verify needs a command and a list of args/);
    assert.match(testDataProblems({ verify: { command: 'node', args: [], timeoutMinutes: 0 } })[0]!, /timeoutMinutes is a positive number/);
    assert.match(testDataProblems({ secrets: ['lowercase'] })[0]!, /secrets is a list of secret names/);

    const profile = {
      id: 'demo',
      repository: { path: '/repo', branch: 'main' },
      context: 'A project.',
      dev: { checks: [{ command: 'node', args: ['--test'] }], scopeAllow: ['src/**'], scopeDeny: [], risk: 'R1', effort: 'low', budgetUsd: 1, timeoutMinutes: 10 },
      review: { effort: 'low', budgetUsd: 1, timeoutMinutes: 10 },
      qa: {
        suite: { kind: 'node-test', repo: '/suite', ref: 'HEAD' },
        environment: { resourceId: 'qa', composeFile: 'compose.yaml', port: 4000, readyPath: '/ready', versionPath: '/version', readyTimeoutSeconds: 60 },
        testData: { cleanup: { command: 'node', args: ['clean.mjs', '${NAMESPACE}'] } },
      },
    };
    assert.deepEqual(profileProblems(profile), ['qa.testData.cleanup needs qa.testData.verify: a cleanup nobody checked does not show the environment is clean']);
  });

  test('the verdict: a data cause blocks, an environment that died explains it, and a prepared run is judged by its tests', () => {
    const base = { deployOk: true, ready: true, level: 'MACHINE_VERIFIED' as const, suite: null, healthyAfter: true };
    assert.equal(deriveQaVerdict({ ...base, dataError: '"node prepare.mjs" exited with 2' }).verdict, 'BLOCKED');
    assert.equal(deriveQaVerdict({ ...base, healthyAfter: false, dataError: '"node prepare.mjs" timed out' }).verdict, 'INFRA_FAILURE');
    assert.equal(deriveQaVerdict({ ...base, level: 'UNVERIFIED', dataError: 'x' }).reasons[0]!.includes('could only be verified'), true, 'the wrong version is said first');
    assert.equal(deriveQaVerdict({ ...base, dataError: null }).verdict, 'INFRA_FAILURE', 'without a data error, a suite that did not run is what it was before');
  });
});

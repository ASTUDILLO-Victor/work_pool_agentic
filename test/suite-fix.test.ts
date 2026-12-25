// Suite rework (WP-ADR-041, matrix 7.3): a QA blocked on its suite gets the suite fixed in a branch of
// the suite repository, retested on the same commit, and approved by the person on its own; only then
// does the project pin it, and the change comes to the person next.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, afterEach, before, beforeEach, describe, test } from 'node:test';
import { decideApproval, inbox, StaleApprovalError } from '../src/approvals.ts';
import type { Pool } from '../src/db/pool.ts';
import { verifyChain, type Actor } from '../src/events.ts';
import { branchExists, git } from '../src/git.ts';
import type { HandlerContext } from '../src/handlers/context.ts';
import { reworkCount, suiteFixOf, suiteOverrideOf, type Subject } from '../src/handlers/followups.ts';
import { handleQa } from '../src/handlers/qa.ts';
import { handleSuiteFix, suiteTestFolders } from '../src/handlers/suite-fix.ts';
import { getProject, upsertProject } from '../src/projects.ts';
import { FakeProvider, VALID_ENVELOPE } from '../src/provider/fake.ts';
import type { DeployAdapter, FailedTest, SuiteAdapter, SuiteProfile, SuiteResult } from '../src/qa/adapters.ts';
import { upsertResource } from '../src/qa/resources.ts';
import { claimNext, getWorkItem, listItems, submit, type WorkItem, type WorkItemEnvelope } from '../src/queue.ts';
import { openTestPool, resetTables } from './helpers/db.ts';
import { context, makeProject, type TestProject } from './helpers/project.ts';

let pool: Pool;
let project: TestProject;
let suiteDir: string;
let suiteRepo: string;
let pinned: string;
const RESOURCE = 'qa-suite-fix';
const person: Actor = { kind: 'human', id: 'owner' };
const STALE: FailedTest = { name: 'GET /api/slug answers 200', message: 'Expected 200, got 404' };

before(async () => {
  pool = await openTestPool();
});
after(async () => {
  await pool.end();
});
beforeEach(async () => {
  await resetTables(pool);
  suiteDir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'harness-suite-')));
  suiteRepo = path.join(suiteDir, 'suite');
  fs.mkdirSync(path.join(suiteRepo, 'test'), { recursive: true });
  fs.writeFileSync(path.join(suiteRepo, 'test', 'api.test.js'), "// calls GET /api/slug\n");
  fs.writeFileSync(path.join(suiteRepo, 'package.json'), '{"type":"module"}\n');
  git(suiteRepo, 'init', '-q', '-b', 'main');
  git(suiteRepo, 'add', '-A');
  git(suiteRepo, 'commit', '-q', '-m', 'suite');
  pinned = git(suiteRepo, 'rev-parse', 'main');
  project = await makeProject(pool, 'demo', {
    qa: {
      suite: { kind: 'node-test', repo: suiteRepo, ref: pinned },
      environment: { resourceId: RESOURCE, composeFile: 'compose.qa.yaml', port: 1, readyPath: '/health/ready', versionPath: '/version', readyTimeoutSeconds: 1 },
    },
  });
  await upsertResource(pool, { id: RESOURCE, projectId: 'demo', url: 'http://fake', baselineSha: null }, new Date());
});
afterEach(() => {
  project.cleanup();
  fs.rmSync(suiteDir, { recursive: true, force: true });
});

const deploy: DeployAdapter = {
  name: 'fake-deploy',
  deploy: async () => ({ ok: true, durationMs: 1, outputTail: '' }),
  verify: async (_, commit) => ({ ready: true, level: 'MACHINE_VERIFIED', reportedCommit: commit, version: { commit } }),
  healthy: async () => true,
  logs: async () => '',
};

/** The pinned suite fails on a stale route; any other version passes, unless `alwaysFails`. */
class Suite implements SuiteAdapter {
  readonly name = 'fake-suite';
  readonly refs: string[] = [];
  private readonly behavior: { alwaysFails?: boolean; blocked?: boolean };
  constructor(behavior: { alwaysFails?: boolean; blocked?: boolean } = {}) {
    this.behavior = behavior;
  }
  async run(suite: SuiteProfile): Promise<SuiteResult> {
    this.refs.push(suite.ref);
    const failing = this.behavior.alwaysFails || suite.ref === pinned;
    if (failing && this.behavior.blocked) return { exitCode: 1, total: 2, passed: 1, failed: 0, skipped: 0, failures: [], blocked: [{ name: 'opens the price form', message: 'Undefined step: the price form is open' }], reports: [], output: '', durationMs: 1 };
    if (failing) return { exitCode: 1, total: 2, passed: 1, failed: 1, skipped: 0, failures: [STALE], reports: [], output: '1 failing', durationMs: 1 };
    return { exitCode: 0, total: 2, passed: 2, failed: 0, skipped: 0, failures: [], reports: [], output: 'all good', durationMs: 1 };
  }
}

/** Plays the Lead (blames the suite) and the suite agent (fixes the route, and anything else asked). */
function agents(options: { alsoWrite?: string } = {}): FakeProvider {
  return new FakeProvider((request) => {
    if (request.prompt.startsWith('You are the QA Lead')) {
      return { envelope: { ...VALID_ENVELOPE, validation: 'fail', findings: [{ severity: 'medium', location: STALE.name, description: 'automation: the change renamed /api/slug to /api/slugify (app/src/server.js), and the goal says so' }] } };
    }
    if (request.prompt.startsWith('You fix a QA suite')) {
      fs.writeFileSync(path.join(request.cwd, 'suite', 'test', 'api.test.js'), "// calls GET /api/slugify\n");
      if (options.alsoWrite) fs.writeFileSync(path.join(request.cwd, 'suite', options.alsoWrite), 'tampered\n');
      return { envelope: { ...VALID_ENVELOPE, validation: 'pass' } };
    }
    return {};
  });
}

function subject(): Subject {
  const commit = git(project.repo, 'rev-parse', 'main');
  return { repo: project.repo, branch: 'main', base: commit, commit, diff_sha256: '0'.repeat(64) };
}

function qaEnvelope(): WorkItemEnvelope {
  return {
    id: 'QA-1', type: 'qa', pool: 'qa', project_id: 'demo', risk: 'R1', idempotency_key: 'demo:qa:QA-1', goal: 'Rename the slug route to /api/slugify',
    inputs: [{ kind: 'commit', ...subject() }], scope: { allow: ['src/**'] }, requires: ['docker', 'git'], deliverable: { kind: 'verdict' },
    budget: { minutes_max: 30, on_exceed: 'abort' }, resource_id: RESOURCE, subject: subject(), checks: [{ command: 'node', args: ['--test'] }],
  };
}

const claim = () => claimNext(pool, { workerId: 'test-worker', capabilities: ['provider:anthropic', 'git', 'docker'], pools: ['qa'], ttlSeconds: 120, now: new Date() });
const children = async (id: string): Promise<WorkItem[]> => (await listItems(pool, { rootId: 'QA-1' })).filter((i) => i.parentId === id);

async function turn(provider: FakeProvider, suite: Suite): Promise<WorkItem> {
  const claimed = await claim();
  assert.ok(claimed, 'an item should be eligible');
  const ctx: HandlerContext = { ...context(pool, provider, project.dataDir), qa: { deploy, suites: { 'node-test': suite } } };
  await (suiteFixOf(claimed.item) ? handleSuiteFix(ctx, claimed.item, claimed.lease) : handleQa(ctx, claimed.item, claimed.lease));
  return (await getWorkItem(pool, claimed.item.id))!;
}

describe('a QA blocked on its suite', () => {
  test('gets the suite fixed in a branch, retested on the same commit, and pinned only when the person approves it', async () => {
    const provider = agents();
    const suite = new Suite();
    await submit(pool, qaEnvelope(), new Date());

    const qa = await turn(provider, suite);
    assert.equal(qa.verdict, 'BLOCKED');
    const [fixItem] = await children('QA-1');
    assert.equal(fixItem?.type, 'rework');
    assert.equal(fixItem?.pool, 'qa', 'matrix 7.3: the rework goes to the qa pool');
    assert.deepEqual(suiteFixOf(fixItem!)?.allow, ['test/**']);
    assert.deepEqual(suiteFixOf(fixItem!)?.failures.map((f) => [f.test, f.cause]), [[STALE.name, 'automation']]);
    assert.equal(await reworkCount(pool, fixItem!.id), 0, 'a suite rework does not use up the change\'s cycles');

    const fixed = await turn(provider, suite);
    assert.equal(fixed.verdict, 'PASSED');
    const branch = `suite/${fixed.id}`;
    assert.ok(branchExists(suiteRepo, branch), 'the fix lives on its own branch of the suite repository');
    assert.equal(git(suiteRepo, 'rev-parse', 'main'), pinned, 'the suite\'s main line never moves');
    const [rerun] = await children(fixed.id);
    const override = suiteOverrideOf(rerun!)!;
    assert.equal(override.ref, git(suiteRepo, 'rev-parse', branch));
    assert.deepEqual(rerun!.envelope.subject, qa.envelope.subject, 'the same commit of the change');

    const retested = await turn(provider, suite);
    assert.equal(retested.verdict, 'PASSED');
    assert.deepEqual(suite.refs, [pinned, override.ref]);
    assert.equal((await getProject(pool, 'demo'))?.profile.qa?.suite.ref, pinned, 'nothing pinned before the person decides');
    const [suiteApproval] = await inbox(pool);
    assert.equal(suiteApproval?.envelope.approves, 'suite');
    assert.equal(suiteApproval?.envelope.goal, 'Pin the fixed QA suite for: Rename the slug route to /api/slugify');
    assert.equal(rerun!.envelope.goal, 'Rename the slug route to /api/slugify', 'the QA that runs again keeps the goal of the change');

    const decided = await decideApproval(pool, suiteApproval!.id, 'approved', person, undefined, new Date());
    assert.equal(decided.mergeCommand, null, 'a suite change is pinned, not merged');
    assert.equal((await getProject(pool, 'demo'))?.profile.qa?.suite.ref, override.ref);
    assert.equal(decided.queued.length, 1);
    const [changeApproval] = await inbox(pool);
    assert.equal(changeApproval?.envelope.approves, undefined);
    assert.deepEqual(changeApproval?.envelope.subject, qa.envelope.subject, 'now the person decides on the change');
    assert.equal(changeApproval?.envelope.goal, 'Rename the slug route to /api/slugify', 'with the goal of the change, not of the suite fix');
    const { rows } = await pool.query("SELECT payload FROM events WHERE type = 'qa.suite_pinned'");
    assert.deepEqual([rows[0].payload.from, rows[0].payload.to], [pinned, override.ref]);
    assert.equal((await verifyChain(pool)).ok, true);
  });

  test('rejecting the suite change leaves everything as it was', async () => {
    const provider = agents();
    const suite = new Suite();
    await submit(pool, qaEnvelope(), new Date());
    for (let i = 0; i < 3; i++) await turn(provider, suite);
    const [suiteApproval] = await inbox(pool);
    const decided = await decideApproval(pool, suiteApproval!.id, 'rejected', person, 'the old route is still public', new Date());
    assert.match(decided.notices[0]!, /stays pinned at/);
    assert.equal((await getProject(pool, 'demo'))?.profile.qa?.suite.ref, pinned);
    assert.deepEqual(await inbox(pool), []);
  });

  test('a suite fix that writes outside the test folders is not used; the person decides', async () => {
    await submit(pool, qaEnvelope(), new Date());
    const provider = agents({ alsoWrite: 'package.json' });
    await turn(provider, new Suite());
    const fixed = await turn(provider, new Suite());
    assert.equal(fixed.verdict, 'BLOCKED');
    assert.equal(branchExists(suiteRepo, `suite/${fixed.id}`), false, 'nothing kept');
    const [next] = await children(fixed.id);
    assert.equal(next?.type, 'approval');
    assert.match(String(next?.envelope.note), /outside the suite's test folders: package.json/);
  });

  test('a QA that still fails with the proposed suite goes to the person, and nothing else is tried', async () => {
    await submit(pool, qaEnvelope(), new Date());
    const provider = agents();
    const suite = new Suite({ alwaysFails: true });
    for (let i = 0; i < 3; i++) await turn(provider, suite);
    const all = await listItems(pool, { rootId: 'QA-1' });
    assert.deepEqual(all.map((i) => i.type), ['qa', 'rework', 'qa', 'approval']);
    assert.match(String(all[3]!.envelope.note), /even with the proposed suite/);
    assert.equal((await getProject(pool, 'demo'))?.profile.qa?.suite.ref, pinned);
  });

  test('tests the suite cannot run as written get a suite rework too, without a Lead', async () => {
    await submit(pool, qaEnvelope(), new Date());
    const provider = agents();
    await turn(provider, new Suite({ blocked: true }));
    const [fixItem] = await children('QA-1');
    assert.deepEqual(suiteFixOf(fixItem!)?.failures.map((f) => [f.test, f.cause, f.reason]), [['opens the price form', 'automation', 'the suite cannot run it as written']]);
    assert.equal(provider.requests.length, 0, 'no Lead was needed');
  });

  test('approving a suite fix started from a version the project no longer pins is refused', async () => {
    const provider = agents();
    await submit(pool, qaEnvelope(), new Date());
    for (let i = 0; i < 3; i++) await turn(provider, new Suite());
    const current = (await getProject(pool, 'demo'))!.profile;
    await upsertProject(pool, 'demo', { ...current, qa: { ...current.qa!, suite: { ...current.qa!.suite, ref: 'f00d'.repeat(10) } } }, new Date());
    const [suiteApproval] = await inbox(pool);
    await assert.rejects(decideApproval(pool, suiteApproval!.id, 'approved', person, undefined, new Date()), (error: Error) => error instanceof StaleApprovalError && /pins its suite at f00df00df00d now/.test(error.message));
  });
});

test('the suite folders an agent may write: the tests, never the engine or the packages', () => {
  assert.deepEqual(suiteTestFolders({ kind: 'node-test', repo: 'r', ref: 'c' }), ['test/**']);
  assert.deepEqual(suiteTestFolders({ kind: 'k0lmena', repo: 'r', ref: 'c', profile: 'api' }), [
    'herramientas/k0lmena/api/features/**', 'herramientas/k0lmena/api/steps/**', 'herramientas/k0lmena/web/features/**', 'herramientas/k0lmena/web/steps/**',
  ]);
});

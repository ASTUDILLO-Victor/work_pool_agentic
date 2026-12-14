import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { after, afterEach, before, beforeEach, describe, test } from 'node:test';
import { inbox } from '../src/approvals.ts';
import type { Pool } from '../src/db/pool.ts';
import { verifyChain } from '../src/events.ts';
import type { HandlerContext } from '../src/handlers/context.ts';
import { acquireLease } from '../src/leases.ts';
import { FakeProvider, VALID_ENVELOPE } from '../src/provider/fake.ts';
import type { DeployAdapter, SuiteAdapter } from '../src/qa/adapters.ts';
import { getResource, upsertResource } from '../src/qa/resources.ts';
import { claimNext, getWorkItem, listItems, submit } from '../src/queue.ts';
import { runWorker, WORKER_CAPABILITIES, WORKER_POOLS } from '../src/worker.ts';
import { envelope, openTestPool, resetTables } from './helpers/db.ts';
import { context, devEnvelope, FIXED_SLUGIFY, makeProject, type TestProject } from './helpers/project.ts';

let pool: Pool;
let project: TestProject;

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
      suite: { kind: 'node-test', repo: 'unused', ref: 'pinned' },
      environment: { resourceId: 'qa-demo', composeFile: 'compose.qa.yaml', port: 1, readyPath: '/health/ready', versionPath: '/version', readyTimeoutSeconds: 1 },
    },
  });
  await upsertResource(pool, { id: 'qa-demo', projectId: 'demo', url: 'http://fake', baselineSha: 'baseline' }, new Date());
});
afterEach(() => project.cleanup());

const passingDeploy: DeployAdapter = {
  name: 'fake-deploy',
  deploy: async () => ({ ok: true, durationMs: 1, outputTail: '' }),
  verify: async (_, commit) => ({ ready: true, level: 'MACHINE_VERIFIED', reportedCommit: commit, version: { commit } }),
  healthy: async () => true,
  logs: async () => '',
};
const passingSuite: SuiteAdapter = {
  name: 'fake-suite',
  run: async () => ({ exitCode: 0, total: 2, passed: 2, failed: 0, skipped: 0, failures: [], reports: [], output: '', durationMs: 1 }),
};

// Plays both agents: the developer when it may write, the reviewer when it may not.
const agents = () =>
  new FakeProvider((request) => {
    if (request.guard && request.guard.writeAllow.length > 0) fs.writeFileSync(path.join(request.cwd, 'src', 'slugify.js'), FIXED_SLUGIFY);
    return { envelope: { ...VALID_ENVELOPE, validation: 'pass' } };
  });

const workerContext = (provider = agents()): HandlerContext => ({ ...context(pool, provider, project.dataDir), qa: { deploy: passingDeploy, suites: { 'node-test': passingSuite } } });
const untilIdle = { pools: WORKER_POOLS, capabilities: WORKER_CAPABILITIES, mode: 'until-idle' as const, pollMs: 10 };

describe('worker', () => {
  test('runs the whole circuit until only the person is left: dev, review, QA, approval', async () => {
    await submit(pool, devEnvelope('WI-1'), new Date());
    const result = await runWorker(workerContext(), untilIdle);
    assert.equal(result.processed, 3);

    const chain = await listItems(pool, { rootId: 'WI-1' });
    assert.deepEqual(chain.map((i) => `${i.type}:${i.verdict ?? i.status}`), ['dev:PASSED', 'review:PASSED', 'qa:PASSED', 'approval:queued']);
    assert.deepEqual((await inbox(pool)).map((i) => i.type), ['approval']);
    assert.equal((await getResource(pool, 'qa-demo'))?.status, 'AVAILABLE');
    assert.equal((await verifyChain(pool)).ok, true);
  });

  test('a second instance with the same worker id refuses to start', async () => {
    const holder = await pool.connect();
    try {
      await holder.query("SELECT pg_advisory_lock(hashtext('worker:test-worker'))");
      await assert.rejects(runWorker(workerContext(), untilIdle), /Another instance of worker test-worker is running/);
    } finally {
      await holder.query("SELECT pg_advisory_unlock(hashtext('worker:test-worker'))");
      holder.release();
    }
  });

  test('on start it recovers the leases of its dead previous instance', async () => {
    await submit(pool, devEnvelope('WI-1'), new Date());
    const claimed = await claimNext(pool, { workerId: 'test-worker', capabilities: WORKER_CAPABILITIES, pools: ['dev'], ttlSeconds: 600, now: new Date() });
    assert.ok(claimed);
    await acquireLease(pool, { kind: 'resource', targetId: 'qa-demo', holder: { kind: 'worker', id: 'test-worker' }, term: { ttlSeconds: 600 }, now: new Date() });

    const result = await runWorker(workerContext(), { ...untilIdle, pools: [] });
    assert.equal(result.recovered.length, 2);
    const item = await getWorkItem(pool, 'WI-1');
    assert.equal(item?.status, 'queued');
    assert.equal((await getResource(pool, 'qa-demo'))?.status, 'QUARANTINED', 'an interrupted QA run leaves the environment for a person to check');
  });

  test('an item with no handler is closed as an infrastructure failure instead of hanging', async () => {
    await submit(pool, envelope('WI-9', { type: 'maintenance', requires: [] }), new Date());
    await runWorker(workerContext(), { ...untilIdle, mode: 'once' });
    const item = await getWorkItem(pool, 'WI-9');
    assert.equal(item?.status, 'failed');
    assert.equal(item?.verdict, 'INFRA_FAILURE');
  });
});

// Retries of infrastructure failures (WP-ADR-037, WORK-POOL-AGENT.md section 5.3): an item that failed
// for a reason outside the change runs again later, up to three attempts, and only then reaches a person.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { after, afterEach, before, beforeEach, describe, test } from 'node:test';
import type { Pool } from '../src/db/pool.ts';
import { verifyChain } from '../src/events.ts';
import type { HandlerContext } from '../src/handlers/context.ts';
import { handleDev } from '../src/handlers/dev.ts';
import { handleQa } from '../src/handlers/qa.ts';
import { upsertProject } from '../src/projects.ts';
import { FakeProvider, VALID_ENVELOPE } from '../src/provider/fake.ts';
import type { RunOutcome } from '../src/provider/types.ts';
import type { DeployAdapter, SuiteAdapter } from '../src/qa/adapters.ts';
import { upsertResource } from '../src/qa/resources.ts';
import { claimNext, getWorkItem, listItems, releaseDueRetries, submit, type WorkItem, type WorkItemEnvelope } from '../src/queue.ts';
import { MAX_ATTEMPTS, mayRetry, retryDelayMinutes } from '../src/retries.ts';
import { runWorker, WORKER_CAPABILITIES, WORKER_POOLS } from '../src/worker.ts';
import { openTestPool, resetTables } from './helpers/db.ts';
import { context, devEnvelope, FIXED_SLUGIFY, makeProject, type TestProject } from './helpers/project.ts';

let pool: Pool;
let project: TestProject;
const RESOURCE = 'qa-retry';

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
      environment: { resourceId: RESOURCE, composeFile: 'compose.qa.yaml', port: 1, readyPath: '/health/ready', versionPath: '/version', readyTimeoutSeconds: 1 },
    },
  });
  await upsertResource(pool, { id: RESOURCE, projectId: 'demo', url: 'http://fake', baselineSha: null }, new Date());
});
afterEach(() => project.cleanup());

const failingDeploy: DeployAdapter = {
  name: 'fake-deploy',
  deploy: async () => ({ ok: false, durationMs: 1, outputTail: 'docker: error during connect' }),
  verify: async () => ({ ready: false, level: 'UNVERIFIED', reportedCommit: null, version: null }),
  healthy: async () => false,
  logs: async () => '',
};
const passingSuite: SuiteAdapter = { name: 'fake-suite', run: async () => ({ exitCode: 0, total: 1, passed: 1, failed: 0, skipped: 0, failures: [], reports: [], output: '', durationMs: 1 }) };

/** A developer whose run ends with `status` on the attempts listed, and works on the others. */
function developer(failing: Record<number, RunOutcome['status']>): FakeProvider {
  let attempt = 0;
  return new FakeProvider((request) => {
    attempt++;
    if (failing[attempt]) return { status: failing[attempt], envelope: null };
    fs.writeFileSync(path.join(request.cwd, 'src', 'slugify.js'), FIXED_SLUGIFY);
    return { envelope: { ...VALID_ENVELOPE, validation: 'pass' } };
  });
}

const ctxWith = (provider: FakeProvider, extra: Partial<HandlerContext> = {}): HandlerContext => ({ ...context(pool, provider, project.dataDir), ...extra });
const claim = (pools = ['dev'], now = new Date()) => claimNext(pool, { workerId: 'test-worker', capabilities: WORKER_CAPABILITIES, pools, ttlSeconds: 120, now });
const item = async (id: string): Promise<WorkItem> => (await getWorkItem(pool, id))!;
const minutesFromNow = (date: Date | null | undefined) => Math.round(((date?.getTime() ?? 0) - Date.now()) / 60_000);

async function devAttempt(provider: FakeProvider, now = new Date()): Promise<void> {
  const claimed = await claim(['dev'], now);
  assert.ok(claimed, 'the item should be eligible');
  await handleDev(ctxWith(provider), claimed.item, claimed.lease);
}

describe('retrying infrastructure failures', () => {
  test('a timeout waits and runs again, with a growing wait; after the third attempt it closes for a person', async () => {
    const provider = developer({ 1: 'timeout', 2: 'timeout', 3: 'timeout' });
    await submit(pool, devEnvelope('WI-1'), new Date());

    await devAttempt(provider);
    let wi = await item('WI-1');
    assert.equal(wi.status, 'retry_scheduled');
    assert.equal(minutesFromNow(wi.retryAt), 5);
    assert.equal(await claim(), null, 'not before its time');
    assert.deepEqual(await releaseDueRetries(pool, new Date()), [], 'nothing due yet');
    assert.deepEqual(await releaseDueRetries(pool, new Date(Date.now() + 6 * 60_000)), ['WI-1']);

    await devAttempt(provider);
    wi = await item('WI-1');
    assert.equal(wi.status, 'retry_scheduled');
    assert.equal(minutesFromNow(wi.retryAt), 20);
    await releaseDueRetries(pool, new Date(Date.now() + 21 * 60_000));

    await devAttempt(provider);
    wi = await item('WI-1');
    assert.equal(wi.status, 'failed');
    assert.equal(wi.verdict, 'INFRA_FAILURE');
    assert.equal(wi.attempts, MAX_ATTEMPTS);
    const { rows } = await pool.query("SELECT type, payload FROM events WHERE work_item_id = 'WI-1' AND type IN ('work_item.retry_scheduled', 'work_item.completed') ORDER BY seq");
    assert.deepEqual(rows.map((r) => r.type), ['work_item.retry_scheduled', 'work_item.retry_scheduled', 'work_item.completed']);
    assert.ok(rows[2].payload.reasons.includes(`no attempt left: this was attempt 3 of ${MAX_ATTEMPTS}`));
    assert.equal((await verifyChain(pool)).ok, true);
  });

  test('a retry that works carries on with the circuit, as if nothing happened', async () => {
    await submit(pool, devEnvelope('WI-1'), new Date());
    const provider = developer({ 1: 'usage_limit' });
    await devAttempt(provider);
    assert.equal(minutesFromNow((await item('WI-1')).retryAt), 30, 'a usage limit waits longer');
    await releaseDueRetries(pool, new Date(Date.now() + 31 * 60_000));
    await devAttempt(provider);
    assert.equal((await item('WI-1')).verdict, 'PASSED');
    const chain = await listItems(pool, { rootId: 'WI-1' });
    assert.deepEqual(chain.map((i) => i.type), ['dev', 'review']);
  });

  test('a QA that could not deploy runs again later instead of landing in the inbox at once', async () => {
    const commit = (await import('../src/git.ts')).git(project.repo, 'rev-parse', 'main');
    const subject = { repo: project.repo, branch: 'main', base: commit, commit, diff_sha256: '0'.repeat(64) };
    const qa: WorkItemEnvelope = {
      id: 'QA-1', type: 'qa', pool: 'qa', project_id: 'demo', risk: 'R1', idempotency_key: 'demo:qa:QA-1', goal: 'QA',
      inputs: [{ kind: 'commit', ...subject }], scope: { allow: ['src/**'] }, requires: ['docker', 'git'], deliverable: { kind: 'verdict' },
      budget: { minutes_max: 30, on_exceed: 'abort' }, resource_id: RESOURCE, subject, checks: [{ command: 'node', args: ['--test'] }],
    };
    await submit(pool, qa, new Date());
    const ctx = ctxWith(new FakeProvider(), { qa: { deploy: failingDeploy, suites: { 'node-test': passingSuite } } });
    for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
      const claimed = await claim(['qa']);
      assert.ok(claimed, `attempt ${attempt} should be eligible`);
      await handleQa(ctx, claimed.item, claimed.lease);
      if (attempt < MAX_ATTEMPTS) {
        assert.equal((await item('QA-1')).status, 'retry_scheduled');
        assert.equal((await listItems(pool, { rootId: 'QA-1' })).length, 1, 'no approval yet');
        await releaseDueRetries(pool, new Date(Date.now() + 25 * 60_000));
      }
    }
    assert.equal((await item('QA-1')).verdict, 'INFRA_FAILURE');
    const approval = (await listItems(pool, { rootId: 'QA-1' })).find((i) => i.type === 'approval');
    assert.match(String(approval?.envelope.note), /QA INFRA_FAILURE: the deployment of the candidate failed \| no attempt left: this was attempt 3 of 3/);
  });

  test('an unexpected error in a handler is retried too', async () => {
    await submit(pool, devEnvelope('WI-1'), new Date());
    const exploding = new FakeProvider(() => {
      throw new Error('ECONNRESET talking to the provider');
    });
    await runWorker(ctxWith(exploding), { pools: WORKER_POOLS, capabilities: WORKER_CAPABILITIES, mode: 'once', pollMs: 10 });
    const wi = await item('WI-1');
    assert.equal(wi.status, 'retry_scheduled');
    const { rows } = await pool.query("SELECT payload FROM events WHERE work_item_id = 'WI-1' AND type = 'work_item.retry_scheduled'");
    assert.match(rows[0].payload.reasons[0], /failed unexpectedly: ECONNRESET/);
  });

  test('a QA of an environment a person deploys is never retried: its next attempt needs a new request', async () => {
    const manual = { ...project.profile, qa: { suite: { kind: 'node-test' as const, repo: 'unused', ref: 'pinned' }, environment: { resourceId: RESOURCE, readyPath: '/health/ready', versionPath: '/version', readyTimeoutSeconds: 1, manual: { steps: ['by hand'] } } } };
    const qaItem = { type: 'qa', projectId: 'demo' } as WorkItem;
    assert.equal(await mayRetry(pool, qaItem), true);
    await upsertProject(pool, 'demo', manual, new Date());
    assert.equal(await mayRetry(pool, qaItem), false);
    assert.equal(await mayRetry(pool, { type: 'dev', projectId: 'demo' } as WorkItem), true);
  });
});

test('the wait grows: 5 then 20 minutes, and 30 then 90 after a usage limit', () => {
  assert.deepEqual([1, 2].map((attempt) => retryDelayMinutes(attempt)), [5, 20]);
  assert.deepEqual([1, 2].map((attempt) => retryDelayMinutes(attempt, true)), [30, 90]);
  assert.equal(retryDelayMinutes(7), 20, 'never beyond the longest wait');
});

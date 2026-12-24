// Several workers at once (WP-ADR-035): what they share must hold. Two real worker processes on one
// repository, git waiting for the locks of another process, one k0lmena installation per lockfile,
// and notifications sent once.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, afterEach, before, beforeEach, describe, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import type { Pool } from '../src/db/pool.ts';
import { emit, tx, verifyChain } from '../src/events.ts';
import { git, isLockContention } from '../src/git.ts';
import { checkEnvironment } from '../src/handlers/context.ts';
import { deliverPending, type Notification, type Notifier } from '../src/notify.ts';
import { upsertResource } from '../src/qa/resources.ts';
import { acquireInstallLock } from '../src/qa/suite-k0lmena.ts';
import { listItems, submit } from '../src/queue.ts';
import { workerIds } from '../src/workers.ts';
import { openTestPool, resetTables } from './helpers/db.ts';
import { devEnvelope, makeProject, type TestProject } from './helpers/project.ts';

const WORKER_SCRIPT = new URL('./helpers/worker-process.ts', import.meta.url);

let pool: Pool;
before(async () => {
  pool = await openTestPool();
});
after(async () => {
  await pool.end();
});

function runProcess(args: string[]): Promise<{ code: number | null; stdout: string; stderr: string }> {
  return new Promise((resolve) => {
    // Not as a child of this test runner: a NODE_TEST_CONTEXT would take over its output.
    const child = spawn(process.execPath, args, { env: checkEnvironment(), windowsHide: true });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (chunk) => (stdout += chunk));
    child.stderr.on('data', (chunk) => (stderr += chunk));
    child.on('close', (code) => resolve({ code, stdout, stderr }));
  });
}

describe('two worker processes on one repository', () => {
  let project: TestProject;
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

  test('share the work, take each item once, wait for each other on the QA environment, and keep the ledger intact', async () => {
    const ids = ['WI-1', 'WI-2', 'WI-3', 'WI-4'];
    for (const id of ids) await submit(pool, devEnvelope(id), new Date());
    const runs = await Promise.all(['w-1', 'w-2'].map((id) => runProcess([fileURLToPath(WORKER_SCRIPT), id, project.dataDir])));
    for (const run of runs) assert.equal(run.code, 0, run.stderr);
    const processed = runs.map((run) => JSON.parse(run.stdout.trim().split('\n').at(-1)!) as { workerId: string; processed: number });

    for (const id of ids) {
      const chain = await listItems(pool, { rootId: id });
      assert.deepEqual(chain.map((i) => `${i.type}:${i.verdict ?? i.status}`), ['dev:PASSED', 'review:PASSED', 'qa:PASSED', 'approval:queued'], `${id}: ${JSON.stringify(chain.map((i) => i.status))}`);
    }
    // Both may claim a QA item for the one environment at the same moment: the one that loses the
    // environment lease returns its item to the queue, attempt not counted, and takes it again later.
    const { rows: returned } = await pool.query<{ id: string }>("SELECT work_item_id AS id FROM events WHERE type = 'work_item.returned'");
    assert.equal(processed.reduce((sum, p) => sum + p.processed, 0), 12 + returned.length, 'each of the 12 items once, plus the returned ones');
    assert.ok(processed.every((p) => p.processed > 0), `both workers took work: ${JSON.stringify(processed)}`);
    const { rows: claims } = await pool.query<{ id: string; n: number }>("SELECT work_item_id AS id, count(*)::int AS n FROM events WHERE type = 'work_item.claimed' GROUP BY 1 HAVING count(*) > 1");
    const returnedIds = returned.map((r) => r.id);
    assert.ok(claims.every((c) => returnedIds.includes(c.id) && c.n === 1 + returnedIds.filter((id) => id === c.id).length), `an item is claimed again only after it was returned: ${JSON.stringify({ claims, returned })}`);
    const { rows: returnedTypes } = await pool.query<{ type: string }>('SELECT DISTINCT type FROM work_items WHERE id = ANY($1)', [returnedIds]);
    assert.ok(returnedTypes.every((r) => r.type === 'qa'), 'only QA items wait for the environment');
    const { rows: overlap } = await pool.query(
      `SELECT a.lease_id FROM leases a JOIN leases b ON a.kind = 'resource' AND b.kind = 'resource' AND a.target_id = b.target_id AND a.lease_id < b.lease_id
       WHERE a.acquired_at < coalesce(b.ended_at, now()) AND b.acquired_at < coalesce(a.ended_at, now())`,
    );
    assert.deepEqual(overlap, [], 'the QA environment was never held by both at once');
    assert.equal((await verifyChain(pool)).ok, true);
  });
});

describe('git and another process\'s lock', () => {
  test('recognizes a lock held by another process, and nothing else', () => {
    assert.equal(isLockContention("fatal: cannot lock ref 'refs/heads/x': Unable to create 'C:/r/.git/refs/heads/x.lock': File exists."), true);
    assert.equal(isLockContention("fatal: Unable to create 'C:/r/.git/index.lock': File exists.\n\nAnother git process seems to be running in this repository"), true);
    assert.equal(isLockContention("fatal: cannot lock ref 'refs/heads/a/b': 'refs/heads/a' exists; cannot create 'refs/heads/a/b'"), false);
    assert.equal(isLockContention("fatal: invalid reference: nope"), false);
  });

  test('waits for the lock instead of failing, and fails at once on anything else', async () => {
    const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'harness-lock-'));
    try {
      git(repo, 'init', '-q', '-b', 'main');
      git(repo, 'commit', '-q', '--allow-empty', '-m', 'first');
      const lock = path.join(repo, '.git', 'refs', 'heads', 'feature.lock');
      fs.writeFileSync(lock, '');
      // Another process lets go of the lock a moment later, while git is retrying in this one.
      const releaser = spawn(process.execPath, ['-e', `setTimeout(() => require('fs').rmSync(${JSON.stringify(lock)}), 1200)`], { windowsHide: true });
      const started = Date.now();
      git(repo, 'branch', 'feature');
      assert.ok(Date.now() - started >= 1000, 'it waited for the lock');
      assert.equal(git(repo, 'rev-parse', 'feature'), git(repo, 'rev-parse', 'main'));
      await new Promise((resolve) => releaser.on('close', resolve));
      assert.throws(() => git(repo, 'rev-parse', '--verify', 'no-such-branch'));
    } finally {
      fs.rmSync(repo, { recursive: true, force: true });
    }
  });
});

describe('one k0lmena installation per lockfile', () => {
  test('a second worker waits for the first installation instead of making its own', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'harness-install-'));
    try {
      const lock = path.join(dir, 'key.lock');
      let installed = false;
      assert.equal(await acquireInstallLock(lock, () => installed, 20), 'acquired');
      const second = acquireInstallLock(lock, () => installed, 20);
      await new Promise((resolve) => setTimeout(resolve, 100));
      installed = true;
      fs.rmSync(lock, { recursive: true });
      assert.equal(await second, 'installed');
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  test('a lock left by a worker that died while installing is taken over', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'harness-install-'));
    try {
      const lock = path.join(dir, 'key.lock');
      fs.mkdirSync(lock);
      const old = new Date(Date.now() - 2 * 3600_000);
      fs.utimesSync(lock, old, old);
      assert.equal(await acquireInstallLock(lock, () => false, 20), 'acquired');
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('notifications with several workers', () => {
  beforeEach(async () => {
    await resetTables(pool);
  });

  test('two workers delivering at the same moment send each notification once', async () => {
    const sent: Notification[] = [];
    const slow: Notifier = {
      name: 'slow',
      required: true,
      send: async (notification) => {
        await new Promise((resolve) => setTimeout(resolve, 30));
        sent.push(notification);
      },
    };
    await deliverPending(pool, [slow], new Date());
    await tx(pool, async (client) => {
      for (let i = 1; i <= 5; i++) emit(client, { type: 'work_item.submitted', actor: { kind: 'system', id: 'test' }, workItemId: `WI-${i}`, payload: { pool: 'human', goal: `decide ${i}` } });
    });
    const results = await Promise.all([deliverPending(pool, [slow], new Date()), deliverPending(pool, [slow], new Date())]);
    assert.deepEqual(results.map((r) => r.sent).sort(), [0, 5]);
    assert.deepEqual(sent.map((n) => n.itemId), ['WI-1', 'WI-2', 'WI-3', 'WI-4', 'WI-5']);
  });
});

test('worker start names its workers base-1 ... base-N, or the base alone', () => {
  assert.deepEqual(workerIds('host-worker', 1), ['host-worker']);
  assert.deepEqual(workerIds('host-worker', 3), ['host-worker-1', 'host-worker-2', 'host-worker-3']);
  assert.throws(() => workerIds('host-worker', 0), /from 1 to 8/);
  assert.throws(() => workerIds('host-worker', 9), /from 1 to 8/);
});

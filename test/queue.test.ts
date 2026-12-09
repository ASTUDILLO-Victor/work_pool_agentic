import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { after, before, beforeEach, describe, test } from 'node:test';
import type { Pool } from '../src/db/pool.ts';
import { expireLeases, heartbeat, StaleFencingTokenError } from '../src/leases.ts';
import { AdmissionError, claimNext, completeItem, getWorkItem, markRunning, recoverWorkItem, submit } from '../src/queue.ts';
import { at, envelope, openTestPool, resetTables, testDatabaseUrl } from './helpers/db.ts';

let pool: Pool;

before(async () => {
  pool = await openTestPool();
});
after(async () => {
  await pool.end();
});
beforeEach(async () => {
  await resetTables(pool);
});

const claimOptions = (workerId: string, now = at(0)) => ({ workerId, capabilities: ['git'], pools: ['dev'], ttlSeconds: 60, now });

describe('admission', () => {
  test('the same idempotency key does not create a second item', async () => {
    const first = await submit(pool, envelope('WI-1'), at(0));
    const again = await submit(pool, envelope('WI-1-retry', { idempotency_key: 'demo:dev:WI-1' }), at(1));
    assert.deepEqual(first, { id: 'WI-1', created: true });
    assert.deepEqual(again, { id: 'WI-1', created: false });
  });

  test('an item without scope, inputs or budget is rejected', async () => {
    const bad = envelope('WI-2', { scope: { allow: [] }, inputs: [], budget: { minutes_max: 0, on_exceed: 'abort' } });
    await assert.rejects(submit(pool, bad, at(0)), (error: unknown) => {
      assert.ok(error instanceof AdmissionError);
      assert.equal(error.problems.length, 3);
      return true;
    });
  });
});

describe('claiming', () => {
  test('of 20 workers claiming one item at the same time, exactly one gets it', async () => {
    await submit(pool, envelope('WI-1'), at(0));
    const results = await Promise.all(Array.from({ length: 20 }, (_, i) => claimNext(pool, claimOptions(`w${i}`))));
    const winners = results.filter((result) => result !== null);
    assert.equal(winners.length, 1);
    assert.equal(winners[0]?.item.status, 'leased');
    assert.equal(winners[0]?.item.attempts, 1);
  });

  test('with several workers and items, every item is claimed exactly once', async () => {
    for (let i = 1; i <= 12; i++) await submit(pool, envelope(`WI-${i}`), at(i));

    const claimedBy = new Map<string, string>();
    const drain = async (workerId: string): Promise<void> => {
      for (;;) {
        const claimed = await claimNext(pool, claimOptions(workerId, at(100)));
        if (!claimed) return;
        assert.ok(!claimedBy.has(claimed.item.id), `${claimed.item.id} claimed twice`);
        claimedBy.set(claimed.item.id, workerId);
      }
    };
    await Promise.all(['w1', 'w2', 'w3', 'w4', 'w5'].map(drain));

    assert.equal(claimedBy.size, 12);
    const { rows } = await pool.query("SELECT count(*)::int AS n FROM leases WHERE kind = 'work' AND status = 'active'");
    assert.equal(rows[0].n, 12);
  });

  test('higher priority first, and an item is only offered to workers with its capabilities', async () => {
    await submit(pool, envelope('WI-low', { priority: 'P3' }), at(0));
    await submit(pool, envelope('WI-high', { priority: 'P0' }), at(1));
    await submit(pool, envelope('WI-browser', { priority: 'P0', requires: ['git', 'browser:chromium'] }), at(2));

    const first = await claimNext(pool, claimOptions('w1', at(10)));
    assert.equal(first?.item.id, 'WI-high');
    const second = await claimNext(pool, claimOptions('w1', at(11)));
    assert.equal(second?.item.id, 'WI-low', 'WI-browser needs a capability w1 lacks');
    assert.equal(await claimNext(pool, claimOptions('w1', at(12))), null);
  });

  test('completion is fenced: a stale token cannot complete the item', async () => {
    await submit(pool, envelope('WI-1'), at(0));
    const claimed = await claimNext(pool, claimOptions('w1'));
    assert.ok(claimed);
    await markRunning(pool, 'WI-1', claimed.lease.fencingToken, at(1));
    await assert.rejects(completeItem(pool, 'WI-1', claimed.lease.fencingToken + 1000, { status: 'completed', verdict: 'PASSED' }, at(2)), StaleFencingTokenError);

    const done = await completeItem(pool, 'WI-1', claimed.lease.fencingToken, { status: 'completed', verdict: 'PASSED' }, at(3));
    assert.equal(done.status, 'completed');
    const { rows } = await pool.query("SELECT status FROM leases WHERE target_id = 'WI-1'");
    assert.equal(rows[0].status, 'released');
  });
});

function runChild(script: string, env: NodeJS.ProcessEnv): Promise<{ code: number | null; stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [script], { env: { ...process.env, ...env }, windowsHide: true });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (chunk) => (stdout += chunk));
    child.stderr.on('data', (chunk) => (stderr += chunk));
    child.on('error', reject);
    child.on('close', (code) => resolve({ code, stdout, stderr }));
  });
}

describe('crash recovery', () => {
  test('a worker that dies mid-run loses the item, which is then processed once by another worker', async () => {
    await submit(pool, envelope('WI-1'), at(0));

    const child = await runChild(fileURLToPath(new URL('./helpers/claim-and-die.ts', import.meta.url)), {
      HARNESS_TEST_DATABASE_URL: testDatabaseUrl(),
      HARNESS_TEST_NOW: at(0).toISOString(),
    });
    assert.equal(child.code, 1, `the child should exit with 1; stderr: ${child.stderr}`);
    const dead = JSON.parse(child.stdout) as { itemId: string; leaseId: number; token: number };
    assert.equal(dead.itemId, 'WI-1');

    assert.equal(await claimNext(pool, claimOptions('w2', at(30))), null, 'still leased to the dead worker before its deadline');

    const swept = await expireLeases(pool, at(61));
    assert.equal(swept.expired.length, 1);
    assert.equal(await claimNext(pool, claimOptions('w2', at(62))), null, 'expired but not recovered: still blocked');

    const requeued = await recoverWorkItem(pool, dead.leaseId, 'worker process gone', at(63));
    assert.equal(requeued.status, 'queued');

    const retry = await claimNext(pool, claimOptions('w2', at(64)));
    assert.ok(retry);
    assert.equal(retry.item.attempts, 2);

    await assert.rejects(heartbeat(pool, dead.leaseId, dead.token, 60, at(65)), StaleFencingTokenError);
    await assert.rejects(completeItem(pool, 'WI-1', dead.token, { status: 'completed', verdict: 'PASSED' }, at(65)), StaleFencingTokenError);

    await completeItem(pool, 'WI-1', retry.lease.fencingToken, { status: 'completed', verdict: 'PASSED' }, at(66));
    const item = await getWorkItem(pool, 'WI-1');
    assert.equal(item?.status, 'completed');
    const { rows } = await pool.query("SELECT count(*)::int AS n FROM leases WHERE target_id = 'WI-1' AND end_reason = 'completed'");
    assert.equal(rows[0].n, 1, 'completed exactly once');
  });

  test('an item that keeps losing its worker ends in dead_letter', async () => {
    await submit(pool, envelope('WI-1'), at(0));
    let now = 0;
    for (let attempt = 1; attempt <= 3; attempt++) {
      const claimed = await claimNext(pool, claimOptions(`w${attempt}`, at(now)));
      assert.ok(claimed);
      now += 61;
      await expireLeases(pool, at(now));
      const item = await recoverWorkItem(pool, claimed.lease.leaseId, `attempt ${attempt} lost`, at(now + 1), 3);
      assert.equal(item.status, attempt < 3 ? 'queued' : 'dead_letter');
      now += 2;
    }
  });
});

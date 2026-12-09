import assert from 'node:assert/strict';
import { after, before, beforeEach, describe, test } from 'node:test';
import type { Pool } from '../src/db/pool.ts';
import { appendEvents, canonicalJson, emit, SYSTEM, tx, verifyChain } from '../src/events.ts';
import { acquireLease } from '../src/leases.ts';
import { claimNext, completeItem, submit } from '../src/queue.ts';
import { at, envelope, openTestPool, resetTables } from './helpers/db.ts';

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

describe('events', () => {
  test('canonical JSON does not depend on key order', () => {
    assert.equal(canonicalJson({ b: 1, a: { d: [1, { y: 2, x: 1 }], c: null } }), canonicalJson({ a: { c: null, d: [1, { x: 1, y: 2 }] }, b: 1 }));
  });

  test('state changes leave a verifiable chain of events', async () => {
    await submit(pool, envelope('WI-1'), at(0));
    const claimed = await claimNext(pool, { workerId: 'w1', capabilities: ['git'], pools: ['dev'], ttlSeconds: 60, now: at(1) });
    assert.ok(claimed);
    await completeItem(pool, 'WI-1', claimed.lease.fencingToken, { status: 'completed', verdict: 'PASSED', details: { commit: 'abc' } }, at(2));

    const { rows } = await pool.query<{ type: string }>('SELECT type FROM events ORDER BY seq');
    assert.deepEqual(rows.map((r) => r.type), ['work_item.submitted', 'lease.acquired', 'work_item.claimed', 'work_item.completed']);
    assert.deepEqual(await verifyChain(pool), { ok: true, events: 4 });
  });

  test('editing an event by hand breaks the chain at that event', async () => {
    await appendEvents(pool, [
      { type: 'test.one', actor: SYSTEM, payload: { n: 1 } },
      { type: 'test.two', actor: SYSTEM, payload: { n: 2 } },
      { type: 'test.three', actor: SYSTEM, payload: { n: 3 } },
    ]);
    await pool.query(`UPDATE events SET payload = '{"n": 99}' WHERE type = 'test.two'`);
    const result = await verifyChain(pool);
    assert.equal(result.ok, false);
    assert.equal(result.brokenAt, 2);
    assert.match(result.reason ?? '', /hash/);
  });

  test('deleting an event breaks the link of the next one', async () => {
    await appendEvents(pool, [1, 2, 3].map((n) => ({ type: `test.${n}`, actor: SYSTEM, payload: { n } })));
    await pool.query("DELETE FROM events WHERE type = 'test.2'");
    const result = await verifyChain(pool);
    assert.equal(result.ok, false);
    assert.equal(result.brokenAt, 3);
    assert.match(result.reason ?? '', /prev_hash/);
  });

  test('a rolled back transaction leaves no events', async () => {
    await assert.rejects(
      tx(pool, async (client) => {
        emit(client, { type: 'test.lost', actor: SYSTEM });
        throw new Error('boom');
      }),
      /boom/,
    );
    const { rows } = await pool.query('SELECT count(*)::int AS n FROM events');
    assert.equal(rows[0].n, 0);
  });

  test('concurrent writers keep a single unbroken chain', async () => {
    await Promise.all(
      Array.from({ length: 15 }, (_, i) =>
        acquireLease(pool, { kind: 'resource', targetId: `R-${i}`, holder: { kind: 'worker', id: `w${i}` }, term: { ttlSeconds: 60 }, now: at(i) }),
      ),
    );
    assert.deepEqual(await verifyChain(pool), { ok: true, events: 15 });
  });

  test('tx() refuses a client that did not come from tx()', async () => {
    const client = await pool.connect();
    try {
      await assert.rejects(tx(client, async () => undefined), /enclosing tx/);
    } finally {
      client.release();
    }
  });
});

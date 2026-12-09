import assert from 'node:assert/strict';
import { after, before, beforeEach, describe, test } from 'node:test';
import type { Pool } from '../src/db/pool.ts';
import {
  acquireLease,
  assertFence,
  expireLeases,
  heartbeat,
  LeaseStateError,
  recoverLease,
  releaseLease,
  StaleFencingTokenError,
  transferLease,
} from '../src/leases.ts';
import { at, openTestPool, resetTables } from './helpers/db.ts';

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

const worker = (id: string) => ({ kind: 'worker' as const, id });
const person = (id: string) => ({ kind: 'human' as const, id });

describe('leases', () => {
  test('only one of many concurrent acquisitions of the same resource wins', async () => {
    const attempts = Array.from({ length: 10 }, (_, i) =>
      acquireLease(pool, { kind: 'resource', targetId: 'QA-DEMO', holder: worker(`w${i}`), term: { ttlSeconds: 60 }, now: at(0) }),
    );
    const results = await Promise.all(attempts);
    assert.equal(results.filter((lease) => lease !== null).length, 1);
    const { rows } = await pool.query("SELECT count(*)::int AS n FROM leases WHERE target_id = 'QA-DEMO'");
    assert.equal(rows[0].n, 1);
  });

  test('a heartbeat extends the lease; without it the sweep expires it and the target stays blocked', async () => {
    const lease = await acquireLease(pool, { kind: 'resource', targetId: 'QA-DEMO', holder: worker('w1'), term: { ttlSeconds: 60 }, now: at(0) });
    assert.ok(lease);

    const extended = await heartbeat(pool, lease.leaseId, lease.fencingToken, 60, at(50));
    assert.deepEqual(extended.expiresAt, at(110));
    assert.equal((await expireLeases(pool, at(100))).expired.length, 0, 'still alive at 100 s thanks to the heartbeat');

    const swept = await expireLeases(pool, at(110));
    assert.equal(swept.expired.length, 1);
    assert.equal(swept.expired[0]?.status, 'expired');

    const blocked = await acquireLease(pool, { kind: 'resource', targetId: 'QA-DEMO', holder: worker('w2'), term: { ttlSeconds: 60 }, now: at(120) });
    assert.equal(blocked, null, 'an expired lease is not handed to the next holder');

    await recoverLease(pool, lease.leaseId, 'holder confirmed gone, environment clean', at(130));
    const next = await acquireLease(pool, { kind: 'resource', targetId: 'QA-DEMO', holder: worker('w2'), term: { ttlSeconds: 60 }, now: at(131) });
    assert.ok(next, 'after recovery the target can be leased again');
    assert.ok(next.fencingToken > lease.fencingToken);
  });

  test('a late heartbeat is rejected even before any sweep runs', async () => {
    const lease = await acquireLease(pool, { kind: 'resource', targetId: 'QA-DEMO', holder: worker('w1'), term: { ttlSeconds: 60 }, now: at(0) });
    assert.ok(lease);
    await assert.rejects(heartbeat(pool, lease.leaseId, lease.fencingToken, 60, at(61)), StaleFencingTokenError);
  });

  test('after expiry and a new lease, every command with the old token is rejected', async () => {
    const first = await acquireLease(pool, { kind: 'resource', targetId: 'QA-DEMO', holder: worker('w1'), term: { ttlSeconds: 60 }, now: at(0) });
    assert.ok(first);
    await expireLeases(pool, at(60));
    await recoverLease(pool, first.leaseId, 'recovered in test', at(61));
    const second = await acquireLease(pool, { kind: 'resource', targetId: 'QA-DEMO', holder: worker('w2'), term: { ttlSeconds: 60 }, now: at(62) });
    assert.ok(second);

    await assert.rejects(assertFence(pool, 'resource', 'QA-DEMO', first.fencingToken), StaleFencingTokenError);
    await assert.rejects(heartbeat(pool, first.leaseId, first.fencingToken, 60, at(63)), StaleFencingTokenError);
    await assert.rejects(releaseLease(pool, first.leaseId, first.fencingToken, at(63)), StaleFencingTokenError);
    await assertFence(pool, 'resource', 'QA-DEMO', second.fencingToken);
  });

  test('transferring from a person to a worker issues a larger token and rejects the old one', async () => {
    const operator = await acquireLease(pool, { kind: 'resource', targetId: 'QA-DEMO', holder: person('operator-1'), term: { maxUntil: at(3600) }, now: at(0) });
    assert.ok(operator);

    const qaWorker = await transferLease(pool, operator.leaseId, operator.fencingToken, { holder: worker('qa-1'), term: { ttlSeconds: 180 } }, at(600));
    assert.ok(qaWorker.fencingToken > operator.fencingToken);
    assert.equal(qaWorker.holder.id, 'qa-1');

    await assert.rejects(assertFence(pool, 'resource', 'QA-DEMO', operator.fencingToken), StaleFencingTokenError);
    await assert.rejects(transferLease(pool, operator.leaseId, operator.fencingToken, { holder: worker('qa-2'), term: { ttlSeconds: 180 } }, at(601)), StaleFencingTokenError);
    await assertFence(pool, 'resource', 'QA-DEMO', qaWorker.fencingToken);
  });

  test('a lease held by a person does not expire without heartbeats; past its deadline it is only flagged', async () => {
    const operator = await acquireLease(pool, { kind: 'resource', targetId: 'QA-DEMO', holder: person('operator-1'), term: { maxUntil: at(3600) }, now: at(0) });
    assert.ok(operator);

    const early = await expireLeases(pool, at(1800));
    assert.equal(early.expired.length + early.overdue.length, 0);

    const late = await expireLeases(pool, at(3600));
    assert.equal(late.expired.length, 0, 'never expired automatically');
    assert.equal(late.overdue.length, 1);
    assert.equal(late.overdue[0]?.status, 'active');
    assert.equal(late.overdue[0]?.overdue, true);
    await assertFence(pool, 'resource', 'QA-DEMO', operator.fencingToken);
  });

  test('a person lease needs a deadline and a worker lease needs a TTL', async () => {
    await assert.rejects(
      acquireLease(pool, { kind: 'resource', targetId: 'QA-DEMO', holder: person('operator-1'), term: { ttlSeconds: 60 }, now: at(0) }),
      LeaseStateError,
    );
    await assert.rejects(
      acquireLease(pool, { kind: 'resource', targetId: 'QA-DEMO', holder: worker('w1'), term: { maxUntil: at(60) }, now: at(0) }),
      LeaseStateError,
    );
  });

  test('only an expired lease can be recovered', async () => {
    const lease = await acquireLease(pool, { kind: 'resource', targetId: 'QA-DEMO', holder: worker('w1'), term: { ttlSeconds: 60 }, now: at(0) });
    assert.ok(lease);
    await assert.rejects(recoverLease(pool, lease.leaseId, 'too early', at(10)), LeaseStateError);
  });
});

// Child process for the crash test: claims one item, prints what it holds and exits without
// releasing anything, as a worker that crashes mid-run would.
import { createPool } from '../../src/db/pool.ts';
import { claimNext } from '../../src/queue.ts';

const url = process.env.HARNESS_TEST_DATABASE_URL;
const now = process.env.HARNESS_TEST_NOW;
if (!url || !now) throw new Error('HARNESS_TEST_DATABASE_URL and HARNESS_TEST_NOW are required.');

const pool = createPool(url, 1);
const claimed = await claimNext(pool, {
  workerId: 'worker-that-dies',
  capabilities: ['git'],
  pools: ['dev'],
  ttlSeconds: 60,
  now: new Date(now),
});
const report = JSON.stringify({ itemId: claimed?.item.id ?? null, leaseId: claimed?.lease.leaseId ?? null, token: claimed?.lease.fencingToken ?? null });
process.stdout.write(report, () => process.exit(1));

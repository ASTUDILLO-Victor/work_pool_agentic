// One worker in its own process, for the concurrency test (WP-ADR-035): the real runWorker over the
// test database, with a fake provider and passing QA adapters. Two of these share one repository the
// way two real workers do, including git running at the same time.
// Usage: node test/helpers/worker-process.ts <worker id> <data dir>
import fs from 'node:fs';
import path from 'node:path';
import { createPool } from '../../src/db/pool.ts';
import { FakeProvider, VALID_ENVELOPE } from '../../src/provider/fake.ts';
import type { DeployAdapter, SuiteAdapter } from '../../src/qa/adapters.ts';
import { runWorker, WORKER_CAPABILITIES, WORKER_POOLS } from '../../src/worker.ts';
import { testDatabaseUrl } from './db.ts';
import { context, FIXED_SLUGIFY } from './project.ts';

const [workerId, dataDir] = process.argv.slice(2);
if (!workerId || !dataDir) throw new Error('usage: worker-process.ts <worker id> <data dir>');

const deploy: DeployAdapter = {
  name: 'fake-deploy',
  deploy: async () => ({ ok: true, durationMs: 1, outputTail: '' }),
  verify: async (_, commit) => ({ ready: true, level: 'MACHINE_VERIFIED', reportedCommit: commit, version: { commit } }),
  healthy: async () => true,
  logs: async () => '',
};
const suite: SuiteAdapter = {
  name: 'fake-suite',
  run: async () => ({ exitCode: 0, total: 2, passed: 2, failed: 0, skipped: 0, failures: [], reports: [], output: '', durationMs: 1 }),
};
// Plays both agents: the developer when it may write, the reviewer when it may not.
const provider = new FakeProvider((request) => {
  if (request.guard && request.guard.writeAllow.length > 0) fs.writeFileSync(path.join(request.cwd, 'src', 'slugify.js'), FIXED_SLUGIFY);
  return { envelope: { ...VALID_ENVELOPE, validation: 'pass' } };
});

const pool = createPool(testDatabaseUrl(), 6);
try {
  const ctx = { ...context(pool, provider, dataDir), workerId, qa: { deploy, suites: { 'node-test': suite } } };
  const result = await runWorker(ctx, { pools: WORKER_POOLS, capabilities: WORKER_CAPABILITIES, mode: 'until-idle', pollMs: 10 });
  process.stdout.write(`${JSON.stringify({ workerId, processed: result.processed })}\n`);
} finally {
  await pool.end();
}

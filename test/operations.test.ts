// Continuous operation (WP-ADR-026) and notifications (WP-ADR-027).
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, afterEach, before, beforeEach, describe, test } from 'node:test';
import type { Pool } from '../src/db/pool.ts';
import { SYSTEM } from '../src/events.ts';
import { deliverPending, FileNotifier, notificationsFor, TOAST_SCRIPT, WindowsToastNotifier, type LedgerEvent, type Notification, type Notifier } from '../src/notify.ts';
import { FakeProvider, VALID_ENVELOPE } from '../src/provider/fake.ts';
import { setResourceStatus, upsertResource } from '../src/qa/resources.ts';
import { submit } from '../src/queue.ts';
import { runWorker, WORKER_CAPABILITIES, WORKER_POOLS } from '../src/worker.ts';
import { ALIVE_WINDOW_MS, listWorkers, requestStop, workerState } from '../src/workers.ts';
import { envelope, openTestPool, resetTables } from './helpers/db.ts';
import { context, makeProject, type TestProject } from './helpers/project.ts';

const event = (seq: number, type: string, payload: Record<string, unknown>, ids: Partial<LedgerEvent> = {}): LedgerEvent => ({
  seq, type, project_id: 'demo', work_item_id: 'WI-1', resource_id: null, payload, ...ids,
});

describe('which events notify', () => {
  test('a decision waiting, a failure the harness cannot fix and a quarantine; nothing else', () => {
    const notes = notificationsFor([
      event(1, 'work_item.submitted', { pool: 'dev', goal: 'g' }),
      event(2, 'work_item.submitted', { pool: 'human', goal: 'Fix   the\nplates' }, { work_item_id: 'WI-9' }),
      event(3, 'work_item.completed', { verdict: 'PASSED' }),
      event(4, 'work_item.completed', { verdict: 'FAILED', reasons: ['check failed'] }),
      event(5, 'work_item.completed', { verdict: 'INFRA_FAILURE', error: 'docker is down' }),
      event(6, 'work_item.completed', { verdict: 'BLOCKED', reasons: ['level UNVERIFIED', 'no version'] }),
      event(7, 'resource.status', { status: 'AVAILABLE' }, { resource_id: 'qa-x' }),
      event(8, 'resource.status', { status: 'QUARANTINED', note: 'restore failed' }, { resource_id: 'qa-x' }),
    ]);
    assert.deepEqual(notes.map((n) => [n.seq, n.kind, n.title, n.body]), [
      [2, 'inbox', 'Inbox: demo WI-9', 'Fix the plates'],
      [5, 'failure', 'INFRA_FAILURE: WI-1', 'docker is down'],
      [6, 'failure', 'BLOCKED: WI-1', 'level UNVERIFIED; no version'],
      [8, 'quarantine', 'Quarantined: qa-x', 'restore failed'],
    ]);
  });

  test('long goals are clipped', () => {
    const [note] = notificationsFor([event(1, 'work_item.submitted', { pool: 'human', goal: 'x'.repeat(500) })]);
    assert.equal(note!.body.length, 140);
  });
});

describe('Windows toast', () => {
  test('the script is constant and the text travels only in the environment', async () => {
    const calls: Array<{ file: string; args: string[]; env: NodeJS.ProcessEnv }> = [];
    const notifier = new WindowsToastNotifier(async (file, args, env) => {
      calls.push({ file, args, env });
      return { code: 0, stderr: '' };
    });
    const hostile = `"; Remove-Item C:\\ -Recurse; $(whoami) '`;
    await notifier.send({ kind: 'inbox', title: hostile, body: hostile });
    assert.equal(calls[0]!.file, 'powershell.exe');
    assert.equal(calls[0]!.args.at(-1), TOAST_SCRIPT);
    assert.ok(!calls[0]!.args.join(' ').includes('whoami'), 'the text never reaches the command line');
    assert.equal(calls[0]!.env.HARNESS_TOAST_BODY, hostile);
  });

  test('a failed toast is an error the caller can report', async () => {
    const notifier = new WindowsToastNotifier(async () => ({ code: 1, stderr: 'blocked by policy' }));
    await assert.rejects(notifier.send({ kind: 'test', title: 't', body: 'b' }), /blocked by policy/);
  });
});

describe('delivery from the ledger', () => {
  let pool: Pool;
  let dir: string;
  before(async () => {
    pool = await openTestPool();
    dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'harness-notify-')));
  });
  after(async () => {
    await pool.end();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  beforeEach(async () => resetTables(pool));

  const inboxItem = (id: string) => envelope(id, { type: 'approval', pool: 'human', idempotency_key: `k-${id}`, goal: `decide ${id}` });

  test('the first call starts at the end of the ledger; later items are sent once, in order', async () => {
    await submit(pool, inboxItem('WI-OLD'), new Date(), SYSTEM);
    const file = path.join(dir, 'a.log');
    const notifiers = [new FileNotifier(file)];
    assert.deepEqual(await deliverPending(pool, notifiers, new Date()), { sent: 0, failures: [] }, 'history is not replayed');

    await submit(pool, inboxItem('WI-NEW1'), new Date(), SYSTEM);
    await submit(pool, envelope('WI-DEV'), new Date(), SYSTEM);
    await submit(pool, inboxItem('WI-NEW2'), new Date(), SYSTEM);
    assert.equal((await deliverPending(pool, notifiers, new Date())).sent, 2);
    assert.equal((await deliverPending(pool, notifiers, new Date())).sent, 0, 'nothing twice');
    const lines = fs.readFileSync(file, 'utf8').trim().split('\n').map((line) => JSON.parse(line) as Notification);
    assert.deepEqual(lines.map((n) => n.itemId), ['WI-NEW1', 'WI-NEW2']);
  });

  test('a failed record holds the cursor; a failed optional channel does not', async () => {
    await deliverPending(pool, [], new Date());
    await submit(pool, inboxItem('WI-A'), new Date(), SYSTEM);
    let recordWorks = false;
    const record: Notifier = { name: 'file', required: true, send: async () => { if (!recordWorks) throw new Error('disk full'); } };
    const toast: Notifier = { name: 'windows', send: async () => { throw new Error('toasts blocked'); } };

    const first = await deliverPending(pool, [record, toast], new Date());
    assert.equal(first.sent, 0);
    assert.deepEqual(first.failures, ['file: disk full', 'windows: toasts blocked']);
    recordWorks = true;
    const second = await deliverPending(pool, [record, toast], new Date());
    assert.equal(second.sent, 1, 'retried once the record works, although the toast still fails');
    assert.deepEqual(second.failures, ['windows: toasts blocked']);
    assert.equal((await deliverPending(pool, [record, toast], new Date())).sent, 0);
  });
});

describe('continuous worker', () => {
  let pool: Pool;
  let project: TestProject;
  before(async () => {
    pool = await openTestPool();
  });
  after(async () => pool.end());
  beforeEach(async () => {
    await resetTables(pool);
    project = await makeProject(pool, 'demo');
  });
  afterEach(() => project.cleanup());

  const provider = () => new FakeProvider(() => ({ envelope: { ...VALID_ENVELOPE, validation: 'pass' } }));
  const forever = { pools: WORKER_POOLS, capabilities: WORKER_CAPABILITIES, mode: 'forever' as const, pollMs: 20, maxBackoffMs: 40 };

  test('records itself alive, stops when asked, and is then stopped', async () => {
    const ctx = context(pool, provider(), project.dataDir);
    const running = runWorker(ctx, forever);
    let seen = await listWorkers(pool);
    for (let i = 0; i < 50 && seen.length === 0; i++) {
      await new Promise((resolve) => setTimeout(resolve, 20));
      seen = await listWorkers(pool);
    }
    assert.equal(workerState(seen[0]!, new Date()), 'alive');
    assert.equal(seen[0]!.pid, process.pid);
    assert.deepEqual(await requestStop(pool, new Date()), ['test-worker']);
    const result = await running;
    assert.equal(result.processed, 0);
    const [stopped] = await listWorkers(pool);
    assert.equal(workerState(stopped!, new Date()), 'stopped');
    assert.equal(workerState({ ...stopped!, stoppedAt: null, stopRequestedAt: null, lastSeenAt: new Date(Date.now() - ALIVE_WINDOW_MS - 1) }, new Date()), 'silent');
  });

  test('a notifier that fails outside an item does not end the worker; notifications still flow', async () => {
    const ctx = context(pool, provider(), project.dataDir);
    const sent: Notification[] = [];
    let failuresLeft = 2;
    const flaky: Notifier = {
      name: 'file',
      required: true,
      send: async (n) => {
        if (n.kind !== 'worker' && failuresLeft-- > 0) throw new Error('flaky');
        sent.push(n);
      },
    };
    await upsertResource(pool, { id: 'qa-x', projectId: 'demo', url: 'http://fake', baselineSha: 'b' }, new Date());
    const running = runWorker(ctx, { ...forever, notifiers: [flaky] });
    await new Promise((resolve) => setTimeout(resolve, 150));
    await setResourceStatus(pool, 'qa-x', 'QUARANTINED', new Date(), SYSTEM, { note: 'restore failed' });
    for (let i = 0; i < 100 && !sent.some((n) => n.kind === 'quarantine'); i++) await new Promise((resolve) => setTimeout(resolve, 20));
    await requestStop(pool, new Date());
    await running;
    assert.ok(sent.some((n) => n.kind === 'quarantine' && n.body === 'restore failed'), 'the quarantine arrived after the failures');
  });
});

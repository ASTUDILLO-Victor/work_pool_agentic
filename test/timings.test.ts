// Queue classes and stage times (QA.txt 14; WP-ADR-049).
import assert from 'node:assert/strict';
import { after, before, beforeEach, describe, test } from 'node:test';
import { inbox } from '../src/approvals.ts';
import { requireCurrentSchema } from '../src/db/migrate.ts';
import type { Pool } from '../src/db/pool.ts';
import { profileProblems } from '../src/profile-file.ts';
import { claimNext, closeHumanItem, completeItem, getWorkItem, markRunning, submit } from '../src/queue.ts';
import { DEFAULT_QUEUE_CLASS, queueClassesOf, queueSettingsProblems, resolveQueueClass, UnknownQueueClassError } from '../src/queue-classes.ts';
import { changeQueueClass, queueDev, RequestError } from '../src/submit.ts';
import { formatSeconds, itemTimings, note, recordTiming, timed, timingStats } from '../src/timings.ts';
import { at, envelope, openTestPool, resetTables } from './helpers/db.ts';
import { makeProject, type TestProject } from './helpers/project.ts';

let pool: Pool;
const projects: TestProject[] = [];
const OWNER = { kind: 'human' as const, id: 'owner' };

before(async () => {
  pool = await openTestPool();
});
after(async () => {
  await pool.end();
});
beforeEach(async () => {
  await resetTables(pool);
});
after(() => {
  for (const project of projects) project.cleanup();
});

const claim = (workerId: string, now = at(100), pools = ['dev']) => claimNext(pool, { workerId, capabilities: ['git'], pools, ttlSeconds: 60, now });
const project = async (id: string, queue?: Record<string, unknown>): Promise<TestProject> => {
  const made = await makeProject(pool, id, queue ? { queue } : {});
  projects.push(made);
  return made;
};

describe('queue classes', () => {
  test('a project without its own works with the ones of the harness, the most urgent first', () => {
    const classes = queueClassesOf(undefined);
    assert.deepEqual(classes.map((entry) => `${entry.name} ${entry.priority}`), ['hotfix P0', 'merge-request P1', 'smoke P1', 'performance P2', 'regression P2', 'maintenance P3', 'nightly P3']);
    assert.deepEqual(resolveQueueClass(undefined), { name: DEFAULT_QUEUE_CLASS, priority: 'P1' });
    assert.deepEqual(resolveQueueClass(undefined, 'hotfix'), { name: 'hotfix', priority: 'P0' });
  });

  test('a project adds classes, re-ranks the given ones and names its default', () => {
    const settings = { classes: { release: 'P0' as const, smoke: 'P3' as const }, defaultClass: 'regression' };
    assert.deepEqual(resolveQueueClass(settings, 'release'), { name: 'release', priority: 'P0' });
    assert.deepEqual(resolveQueueClass(settings, 'smoke'), { name: 'smoke', priority: 'P3' });
    assert.deepEqual(resolveQueueClass(settings), { name: 'regression', priority: 'P2' });
    assert.throws(() => resolveQueueClass(settings, 'urgent'), (error: unknown) => error instanceof UnknownQueueClassError && /release \(P0\)/.test(error.message), 'the refusal lists what exists');
  });

  test('a profile with a wrong queue block is refused in words', () => {
    assert.deepEqual(queueSettingsProblems(undefined), []);
    assert.deepEqual(queueSettingsProblems({ classes: { release: 'P0' }, defaultClass: 'release', maxConcurrent: 2 }), []);
    const problems = queueSettingsProblems({ classes: { 'Bad Name': 'P1', late: 'P9' }, defaultClass: 'nope', maxConcurrent: 0 });
    assert.equal(problems.length, 4);
    assert.match(problems.join('\n'), /"Bad Name" is not a class name/);
    assert.match(problems.join('\n'), /queue\.classes\.late is one of P0, P1, P2, P3/);
    assert.match(problems.join('\n'), /queue\.defaultClass is one of the project's classes/);
    assert.match(problems.join('\n'), /queue\.maxConcurrent is a whole number, 1 or more/);
    assert.ok(profileProblems({ id: 'shop', queue: 'fast' }).includes('queue is an object: { classes, defaultClass, maxConcurrent }'), 'checked with the rest of the profile');
  });

  test('a worker takes the highest class first and, within it, the oldest', async () => {
    await submit(pool, envelope('WI-nightly', { priority: 'P3' }), at(0));
    await submit(pool, envelope('WI-mr-old', { priority: 'P1' }), at(1));
    await submit(pool, envelope('WI-mr-new', { priority: 'P1' }), at(2));
    await submit(pool, envelope('WI-hotfix', { priority: 'P0' }), at(3));
    await submit(pool, envelope('WI-regression', { priority: 'P2' }), at(4));
    const order: string[] = [];
    for (let i = 0; i < 5; i++) order.push((await claim(`w${i}`))!.item.id);
    assert.deepEqual(order, ['WI-hotfix', 'WI-mr-old', 'WI-mr-new', 'WI-regression', 'WI-nightly']);
  });

  test('what is handed off from an item keeps its class, so the whole chain of a hotfix moves ahead', async () => {
    await submit(pool, envelope('WI-dev', { priority: 'P0', queue_class: 'hotfix' }), at(0));
    // Follow-ups are built with the usual priority and no class: admission gives them their parent's.
    await submit(pool, envelope('WI-review', { type: 'review', pool: 'review', parent_id: 'WI-dev', idempotency_key: 'WI-dev:review' }), at(1));
    await submit(pool, envelope('WI-qa', { type: 'qa', pool: 'qa', parent_id: 'WI-review', idempotency_key: 'WI-review:qa' }), at(2));
    await submit(pool, envelope('WI-own', { parent_id: 'WI-dev', idempotency_key: 'WI-dev:own', priority: 'P3', queue_class: 'nightly' }), at(3));
    for (const id of ['WI-review', 'WI-qa']) {
      const item = (await getWorkItem(pool, id))!;
      assert.deepEqual([item.priority, item.envelope.priority, item.envelope.queue_class], [0, 'P0', 'hotfix'], id);
    }
    const own = (await getWorkItem(pool, 'WI-own'))!;
    assert.deepEqual([own.priority, own.envelope.queue_class], [3, 'nightly'], 'an item that names its class keeps it');

    await submit(pool, envelope('WI-other', { type: 'review', pool: 'review' }), at(-50));
    assert.equal((await claim('w1', at(100), ['review']))!.item.id, 'WI-review', 'ahead of an older review of ordinary work');
  });

  test('the inbox shows first what is most urgent, then what has waited longest', async () => {
    const approval = (id: string, extra: Record<string, unknown> = {}) => envelope(id, { type: 'approval', pool: 'human', requires: [], ...extra });
    await submit(pool, approval('AP-old'), at(0));
    await submit(pool, approval('AP-nightly', { priority: 'P3', queue_class: 'nightly' }), at(-100));
    await submit(pool, approval('AP-hotfix', { priority: 'P0', queue_class: 'hotfix' }), at(50));
    await submit(pool, approval('AP-new'), at(60));
    assert.deepEqual((await inbox(pool)).map((item) => item.id), ['AP-hotfix', 'AP-old', 'AP-new', 'AP-nightly']);
  });

  test('queueing a change takes the class asked for, the default of the project, or refuses an unknown one', async () => {
    await project('demo', { classes: { release: 'P0' }, defaultClass: 'regression' });
    const urgent = await queueDev(pool, { projectId: 'demo', goal: 'Fix the total', queueClass: 'release' }, at(0), OWNER);
    assert.deepEqual(urgent.queueClass, { name: 'release', priority: 'P0' });
    const plain = await queueDev(pool, { projectId: 'demo', goal: 'Tidy the helper' }, at(1), OWNER);
    assert.deepEqual(plain.queueClass, { name: 'regression', priority: 'P2' });
    const stored = (await getWorkItem(pool, urgent.id))!;
    assert.deepEqual([stored.priority, stored.envelope.queue_class], [0, 'release']);
    await assert.rejects(queueDev(pool, { projectId: 'demo', goal: 'x', queueClass: 'whenever' }, at(2), OWNER), (error: unknown) => error instanceof RequestError && /"whenever" is not a queue class/.test(error.message));
    // A change for an agent asks for a worker that has the provider: the urgent one goes first, the later one after.
    const agent = (workerId: string) => claimNext(pool, { workerId, capabilities: ['git', 'provider:anthropic'], pools: ['dev'], ttlSeconds: 60, now: at(100) });
    assert.equal((await agent('w1'))!.item.id, urgent.id);
    assert.equal((await agent('w2'))!.item.id, plain.id);
  });

  test('work that became urgent is moved, with what came from it that is still open', async () => {
    await project('demo');
    await submit(pool, envelope('WI-dev'), at(0));
    const taken = (await claim('w1', at(10)))!;
    await markRunning(pool, 'WI-dev', taken.lease.fencingToken, at(11));
    await completeItem(pool, 'WI-dev', taken.lease.fencingToken, { status: 'completed', verdict: 'PASSED' }, at(20));
    await submit(pool, envelope('WI-review', { type: 'review', pool: 'review', parent_id: 'WI-dev', idempotency_key: 'WI-dev:review' }), at(21));
    await submit(pool, envelope('WI-ahead', { type: 'review', pool: 'review' }), at(5));

    const moved = await changeQueueClass(pool, 'WI-dev', 'hotfix', at(30), OWNER);
    assert.deepEqual(moved, { queueClass: { name: 'hotfix', priority: 'P0' }, changed: ['WI-review'] }, 'the finished item is left as it ended');
    const review = (await getWorkItem(pool, 'WI-review'))!;
    assert.deepEqual([review.priority, review.envelope.queue_class, review.updatedAt.toISOString()], [0, 'hotfix', at(21).toISOString()], 'its wait in the queue still counts from when it entered');
    assert.equal((await claim('w2', at(40), ['review']))!.item.id, 'WI-review');
    const { rows } = await pool.query("SELECT payload FROM events WHERE type = 'work_item.queue_class_changed'");
    assert.deepEqual(rows.map((row) => row.payload), [{ from: null, to: 'hotfix', priority: 'P0' }]);

    await assert.rejects(changeQueueClass(pool, 'WI-dev', 'whenever', at(41), OWNER), RequestError);
    await assert.rejects(changeQueueClass(pool, 'WI-nope', 'hotfix', at(41), OWNER), /does not exist/);
  });
});

describe('how many items of a project may be in hand at once', () => {
  test('a full project is passed over, and its next item is taken when a place frees', async () => {
    await project('demo', { maxConcurrent: 1 });
    await project('other');
    await submit(pool, envelope('WI-1'), at(0));
    await submit(pool, envelope('WI-2'), at(1));
    await submit(pool, envelope('WI-other', { project_id: 'other', idempotency_key: 'other:dev:1' }), at(2));

    const first = (await claim('w1'))!;
    assert.equal(first.item.id, 'WI-1');
    assert.equal((await claim('w2'))!.item.id, 'WI-other', 'the older item of the full project waits; the next project goes');
    assert.equal(await claim('w3'), null, 'nothing else may start');

    await markRunning(pool, 'WI-1', first.lease.fencingToken, at(101));
    assert.equal(await claim('w3'), null, 'running counts as in hand');
    await completeItem(pool, 'WI-1', first.lease.fencingToken, { status: 'completed', verdict: 'PASSED' }, at(110));
    assert.equal((await claim('w3', at(120)))!.item.id, 'WI-2');
  });

  test('many workers claiming at once never go over the limit', async () => {
    await project('demo', { maxConcurrent: 2 });
    for (let i = 1; i <= 8; i++) await submit(pool, envelope(`WI-${i}`), at(i));
    const results = await Promise.all(Array.from({ length: 12 }, (_, i) => claim(`w${i}`)));
    assert.equal(results.filter((result) => result !== null).length, 2);
    const { rows } = await pool.query<{ n: number }>("SELECT count(*)::int AS n FROM work_items WHERE status = 'leased'");
    assert.equal(rows[0]!.n, 2);
  });

  test('a project without a limit is not held back', async () => {
    await project('demo');
    for (let i = 1; i <= 4; i++) await submit(pool, envelope(`WI-${i}`), at(i));
    const results = await Promise.all(Array.from({ length: 4 }, (_, i) => claim(`w${i}`)));
    assert.equal(results.filter((result) => result !== null).length, 4);
  });
});

describe('stage times', () => {
  test('the wait in the queue is measured when a worker takes the item, under its class', async () => {
    await submit(pool, envelope('WI-1', { queue_class: 'hotfix', priority: 'P0' }), at(0));
    await claim('w1', at(90));
    assert.deepEqual(await itemTimings(pool, 'WI-1'), [{ stage: 'queue_wait', attempt: 1, seconds: 90, startedAt: at(0) }]);
    const { rows } = await pool.query('SELECT project_id, item_type, queue_class FROM stage_timings');
    assert.deepEqual(rows, [{ project_id: 'demo', item_type: 'dev', queue_class: 'hotfix' }]);
  });

  test('the wait for a decision is measured when the person decides', async () => {
    await submit(pool, envelope('AP-1', { type: 'approval', pool: 'human', requires: [] }), at(0));
    await closeHumanItem(pool, 'AP-1', { status: 'completed', verdict: 'PASSED' }, at(600), OWNER);
    assert.deepEqual(await itemTimings(pool, 'AP-1'), [{ stage: 'decision_wait', attempt: 1, seconds: 600, startedAt: at(0) }]);
  });

  test('a stage is timed whether it ends well or throws, and a clock that went back counts as zero', async () => {
    await submit(pool, envelope('WI-1'), at(0));
    const item = (await getWorkItem(pool, 'WI-1'))!;
    const ticks = [at(10), at(25), at(30), at(31)];
    const timer = { db: pool, now: () => ticks.shift()! };
    assert.equal(await timed(timer, item, 'deployment', async () => 'done'), 'done');
    await assert.rejects(timed(timer, item, 'restore', async () => { throw new Error('the environment died'); }), /the environment died/);
    await recordTiming(pool, item, 'test_execution', at(50), at(40));
    assert.deepEqual((await itemTimings(pool, 'WI-1')).map((timing) => [timing.stage, timing.seconds]), [['deployment', 15], ['restore', 1], ['test_execution', 0]]);
  });

  test('a timing that cannot be written never changes the outcome of the work', async () => {
    const lines: string[] = [];
    const broken = { db: { query: async () => { throw new Error('the database is away'); } } as unknown as Pool, now: () => at(0), log: (line: string) => lines.push(line) };
    const item = { id: 'WI-1', projectId: 'demo', type: 'qa', attempts: 1, envelope: {} };
    assert.equal(await timed(broken, item, 'deployment', async () => 42), 42);
    await note(broken, item, 'restore', at(0), at(5));
    assert.deepEqual(lines, ['WI-1: the time of deployment was not recorded: the database is away', 'WI-1: the time of restore was not recorded: the database is away']);
  });

  test('what each stage costs: how many times, the median, the 95th percentile, the longest and the sum', async () => {
    await submit(pool, envelope('QA-1', { type: 'qa', pool: 'qa', queue_class: 'hotfix' }), at(0));
    await submit(pool, envelope('QA-2', { type: 'qa', pool: 'qa', project_id: 'other', idempotency_key: 'other:qa:2' }), at(0));
    const mine = (await getWorkItem(pool, 'QA-1'))!;
    const theirs = (await getWorkItem(pool, 'QA-2'))!;
    for (const seconds of [10, 20, 30, 40, 100]) await recordTiming(pool, mine, 'deployment', at(1000), at(1000 + seconds));
    await recordTiming(pool, mine, 'queue_wait', at(0), at(60));
    await recordTiming(pool, theirs, 'deployment', at(1000), at(1500));
    await recordTiming(pool, mine, 'deployment', at(-9000), at(-8000));

    const all = await timingStats(pool, { since: at(0) });
    assert.deepEqual(all.map((row) => [row.projectId, row.itemType, row.stage, row.runs]), [['demo', 'qa', 'queue_wait', 1], ['demo', 'qa', 'deployment', 5], ['other', 'qa', 'deployment', 1]], 'in the order the stages happen, and nothing older than asked');
    const deployment = all[1]!;
    assert.deepEqual([deployment.median, deployment.max, deployment.total], [30, 100, 200]);
    assert.ok(deployment.p95 > 40 && deployment.p95 <= 100, `p95 ${deployment.p95}`);

    assert.deepEqual((await timingStats(pool, { since: at(0), projectId: 'other' })).map((row) => row.total), [500]);
    assert.deepEqual((await timingStats(pool, { since: at(0), queueClass: 'hotfix' })).map((row) => row.projectId), ['demo', 'demo']);
    assert.deepEqual(await timingStats(pool, { since: at(99_999) }), []);
  });

  test('a database that is behind the code is refused, with the command that brings it up to date', async () => {
    await requireCurrentSchema(pool);
    const client = await pool.connect();
    try {
      // Inside a transaction that is rolled back: the test database itself stays up to date.
      await client.query('BEGIN');
      await client.query("DELETE FROM schema_migrations WHERE id = '007_timings.sql'");
      await assert.rejects(requireCurrentSchema(client as unknown as Pool), /behind this version of the harness \(pending: 007_timings\.sql\)\. Bring it up to date first: npm run harness -- db migrate/);
    } finally {
      await client.query('ROLLBACK');
      client.release();
    }
    await requireCurrentSchema(pool);
  });

  test('seconds read as a person says them', () => {
    assert.deepEqual([0, 0.42, 9, 42.4, 59.6, 185, 3599, 3600, 4350].map(formatSeconds), ['0 s', '0.4 s', '9 s', '42 s', '1 min 00 s', '3 min 05 s', '59 min 59 s', '1 h 00 min', '1 h 12 min']);
  });
});

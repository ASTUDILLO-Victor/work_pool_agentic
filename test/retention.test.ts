// Retention of evidence and logs (QA.txt section 10; WP-ADR-058): what is past the days its project
// keeps it, counted from the moment its chain closed; removed only when a person asks, with the hash
// of every evidence file kept and the event ledger untouched.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { after, afterEach, before, beforeEach, describe, test } from 'node:test';
import type { Pool } from '../src/db/pool.ts';
import { verifyChain, type Actor } from '../src/events.ts';
import { profileProblems } from '../src/profile-file.ts';
import { upsertProject } from '../src/projects.ts';
import { recordEvidence, verifyEvidence, writeEvidence } from '../src/qa/evidence.ts';
import { submit } from '../src/queue.ts';
import { applyRetention, evidenceRemoval, isInside, planTotals, retentionPlan, retentionProblems } from '../src/retention.ts';
import { envelope, openTestPool, resetTables } from './helpers/db.ts';
import { makeProject, type TestProject } from './helpers/project.ts';

let pool: Pool;
let project: TestProject;
const NOW = new Date('2027-06-01T12:00:00Z');
const owner: Actor = { kind: 'human', id: 'owner' };
const daysAgo = (days: number): Date => new Date(NOW.getTime() - days * 86_400_000);

before(async () => {
  pool = await openTestPool();
});
after(async () => {
  await pool.end();
});
beforeEach(async () => {
  await resetTables(pool);
  project = await makeProject(pool, 'demo');
});
afterEach(() => project.cleanup());

/** An item last touched `closedDays` ago, optionally under a parent and still open. Its kind does not matter here. */
async function item(id: string, closedDays: number, options: { parent?: string; status?: string; project?: string } = {}): Promise<void> {
  const projectId = options.project ?? 'demo';
  await submit(pool, envelope(id, { project_id: projectId, idempotency_key: `${projectId}:${id}`, ...(options.parent ? { parent_id: options.parent } : {}) }), daysAgo(closedDays + 1));
  await pool.query('UPDATE work_items SET status = $2, updated_at = $3 WHERE id = $1', [id, options.status ?? 'completed', daysAgo(closedDays)]);
}

/** The evidence package of an item, as a QA run records it, plus what its runs and its working folder left. */
async function leave(id: string): Promise<string> {
  const dir = path.join(project.dataDir, 'evidence', id);
  const evidence = writeEvidence(dir, id, [
    { name: 'verdict.json', kind: 'verdict', content: '{"verdict":"PASSED"}' },
    { name: 'suite-output.txt', kind: 'suite-output', content: 'all good' },
    { name: 'suite/videos/checkout.webm', kind: 'video', content: Buffer.alloc(4096, 3) },
  ]);
  await recordEvidence(pool, id, evidence, daysAgo(200), { kind: 'system', id: 'test-worker' });
  for (const [folder, file] of [['runs', `${id}_01.stdout.json`], ['qa', 'leftover.txt'], ['deployments', 'deployment-request.json']] as const) {
    fs.mkdirSync(path.join(project.dataDir, folder, id), { recursive: true });
    fs.writeFileSync(path.join(project.dataDir, folder, id, file), 'kept for a while');
  }
  return dir;
}

const planned = async (projectId?: string) => (await retentionPlan(pool, project.dataDir, { now: NOW, ...(projectId ? { projectId } : {}) })).entries.map((entry) => `${entry.kind}:${entry.itemId ?? path.basename(entry.path)}`).sort();

describe('what is past its retention', () => {
  test('evidence after 90 days and logs after 180, counted from the day the chain closed', async () => {
    await item('OLD', 200);
    await item('MID', 100);
    await item('NEW', 10);
    for (const id of ['OLD', 'MID', 'NEW']) await leave(id);

    assert.deepEqual(await planned(), ['deployment:MID', 'deployment:OLD', 'evidence:MID', 'evidence:OLD', 'run-logs:OLD', 'workdir:MID', 'workdir:OLD'], 'the logs of MID are 100 days old: they stay until 180');
    const plan = await retentionPlan(pool, project.dataDir, { now: NOW });
    const evidence = plan.entries.find((entry) => entry.kind === 'evidence' && entry.itemId === 'OLD')!;
    assert.deepEqual([evidence.files, evidence.bytes, evidence.days, evidence.projectId], [3, 20 + 8 + 4096, 90, 'demo'], 'the manifest is not counted: it stays');
    assert.equal(evidence.since.getTime(), daysAgo(200).getTime());
    assert.deepEqual(plan.kept, { open: 0, forever: 0, young: 5 });
    assert.deepEqual(planTotals(plan.entries).find((total) => total.kind === 'evidence'), { kind: 'evidence', items: 2, files: 6, bytes: 2 * (20 + 8 + 4096) });

    // Reading the plan changed nothing.
    assert.deepEqual(verifyEvidence(path.join(project.dataDir, 'evidence', 'OLD')), []);
    const { rows } = await pool.query("SELECT count(*)::int AS n FROM events WHERE type LIKE 'retention.%'");
    assert.equal(rows[0].n, 0);
  });

  test('a chain with work still open, or a decision still pending, keeps everything it produced', async () => {
    await item('QA-1', 300);
    await item('AP-1', 300, { parent: 'QA-1', status: 'queued' });
    await leave('QA-1');
    assert.deepEqual(await planned(), [], 'the person has not decided yet: that evidence is not old');
    assert.equal((await retentionPlan(pool, project.dataDir, { now: NOW })).kept.open, 4);

    // The person decides today: the clock starts today.
    await pool.query("UPDATE work_items SET status = 'completed', updated_at = $1 WHERE id = 'AP-1'", [daysAgo(0)]);
    assert.deepEqual(await planned(), []);
    await pool.query("UPDATE work_items SET updated_at = $1 WHERE id = 'AP-1'", [daysAgo(95)]);
    assert.deepEqual(await planned(), ['deployment:QA-1', 'evidence:QA-1', 'workdir:QA-1']);
  });

  test('each project keeps its own days, or keeps everything forever', async () => {
    const short = await makeProject(pool, 'short', { retention: { evidenceDays: 7, logsDays: 14 } });
    const archive = await makeProject(pool, 'archive', { retention: { evidenceDays: 'forever' } });
    try {
      await item('S-1', 10, { project: 'short' });
      await item('A-1', 900, { project: 'archive' });
      await item('D-1', 10);
      for (const id of ['S-1', 'A-1', 'D-1']) await leave(id);

      assert.deepEqual(await planned(), ['deployment:S-1', 'evidence:S-1', 'run-logs:A-1', 'workdir:S-1'], 'the archive keeps its evidence; its logs follow the default');
      assert.deepEqual(await planned('short'), ['deployment:S-1', 'evidence:S-1', 'workdir:S-1']);
      assert.equal((await retentionPlan(pool, project.dataDir, { now: NOW })).kept.forever, 3);
    } finally {
      short.cleanup();
      archive.cleanup();
    }
  });

  test('worker log files go by the day they were last written; a folder of no item is left alone', async () => {
    const logs = path.join(project.dataDir, 'logs');
    fs.mkdirSync(logs, { recursive: true });
    for (const [name, days] of [['worker-old.log', 200], ['worker-new.log', 20]] as const) {
      fs.writeFileSync(path.join(logs, name), 'log line\n');
      fs.utimesSync(path.join(logs, name), daysAgo(days), daysAgo(days));
    }
    fs.writeFileSync(path.join(logs, 'notes.txt'), 'not a log of the harness');
    fs.utimesSync(path.join(logs, 'notes.txt'), daysAgo(900), daysAgo(900));
    fs.mkdirSync(path.join(project.dataDir, 'evidence', 'SPIKE-1'), { recursive: true });
    fs.writeFileSync(path.join(project.dataDir, 'evidence', 'SPIKE-1', 'old.txt'), 'whose is this?');

    assert.deepEqual(await planned(), ['worker-log:worker-old.log']);
    assert.deepEqual(await planned('demo'), [], 'the logs of the machine are not of one project');
  });
});

describe('removing it', () => {
  test('only what the plan lists goes, in the name of who asked; hashes, manifest, database and ledger stay', async () => {
    await item('OLD', 200);
    await item('NEW', 10);
    const dir = await leave('OLD');
    await leave('NEW');
    const before = (await pool.query<{ path: string; sha256: string }>("SELECT path, sha256 FROM artifacts WHERE work_item_id = 'OLD' ORDER BY id")).rows;
    const events = (await pool.query<{ n: number }>('SELECT count(*)::int AS n FROM events')).rows[0]!.n;

    const outcome = await applyRetention(pool, project.dataDir, { now: NOW, actor: owner });
    assert.deepEqual(outcome.failed, []);
    assert.deepEqual(outcome.removed.map((entry) => `${entry.kind}:${entry.itemId}`).sort(), ['deployment:OLD', 'evidence:OLD', 'run-logs:OLD', 'workdir:OLD']);

    assert.deepEqual(fs.readdirSync(dir), ['manifest.json'], 'the manifest stays: it names every file there was, with its hash');
    for (const folder of ['runs', 'qa', 'deployments']) assert.equal(fs.existsSync(path.join(project.dataDir, folder, 'OLD')), false);
    assert.deepEqual(verifyEvidence(path.join(project.dataDir, 'evidence', 'NEW')), [], 'what is not old is whole');
    assert.equal(fs.existsSync(path.join(project.dataDir, 'runs', 'NEW')), true);

    const after = (await pool.query<{ path: string; sha256: string; kind: string; removed_at: Date | null }>("SELECT path, sha256, kind, removed_at FROM artifacts WHERE work_item_id = 'OLD' ORDER BY id")).rows;
    assert.deepEqual(after.map((row) => [row.path, row.sha256]), before.map((row) => [row.path, row.sha256]), 'no row is deleted and no hash changes');
    assert.deepEqual(after.map((row) => [row.kind, row.removed_at?.getTime() ?? null]), [['verdict', NOW.getTime()], ['suite-output', NOW.getTime()], ['video', NOW.getTime()], ['manifest', null]]);
    assert.deepEqual(await evidenceRemoval(pool, 'OLD'), { removedAt: NOW, files: 3, remaining: 0 });
    assert.equal(await evidenceRemoval(pool, 'NEW'), null);

    const { rows: removed } = await pool.query<{ work_item_id: string; actor_id: string; payload: { kind: string; files: number; complete: boolean } }>("SELECT work_item_id, actor_id, payload FROM events WHERE type = 'retention.removed' ORDER BY seq");
    assert.deepEqual(removed.map((event) => [event.work_item_id, event.actor_id, event.payload.kind, event.payload.complete]).sort(), [['OLD', 'owner', 'deployment', true], ['OLD', 'owner', 'evidence', true], ['OLD', 'owner', 'run-logs', true], ['OLD', 'owner', 'workdir', true]]);
    assert.equal((await pool.query<{ n: number }>('SELECT count(*)::int AS n FROM events')).rows[0]!.n, events + 4, 'the ledger only grows');
    assert.equal((await verifyChain(pool)).ok, true);

    // Asking again removes nothing more.
    const again = await applyRetention(pool, project.dataDir, { now: NOW, actor: owner });
    assert.deepEqual([again.plan.entries.length, again.removed.length], [0, 0]);
  });

  test('a link inside a folder is removed as a link: what it points to is not touched', async () => {
    await item('OLD', 200);
    const dir = await leave('OLD');
    const outside = path.join(project.dir, 'outside');
    fs.mkdirSync(outside);
    fs.writeFileSync(path.join(outside, 'precious.txt'), 'not of the harness');
    fs.symlinkSync(outside, path.join(dir, 'linked'), 'junction');
    fs.symlinkSync(outside, path.join(project.dataDir, 'runs', 'OLD', 'linked'), 'junction');

    const outcome = await applyRetention(pool, project.dataDir, { now: NOW, actor: owner });
    assert.deepEqual(outcome.failed, []);
    assert.equal(fs.readFileSync(path.join(outside, 'precious.txt'), 'utf8'), 'not of the harness');
    assert.deepEqual(fs.readdirSync(dir), ['manifest.json']);
    assert.equal(fs.existsSync(path.join(project.dataDir, 'runs', 'OLD')), false);
  });

  test('old worker logs go too, one event each', async () => {
    const logs = path.join(project.dataDir, 'logs');
    fs.mkdirSync(logs, { recursive: true });
    fs.writeFileSync(path.join(logs, 'worker-old.log'), 'log line\n');
    fs.utimesSync(path.join(logs, 'worker-old.log'), daysAgo(400), daysAgo(400));
    const outcome = await applyRetention(pool, project.dataDir, { now: NOW, actor: owner });
    assert.deepEqual(outcome.removed.map((entry) => entry.kind), ['worker-log']);
    assert.equal(fs.existsSync(path.join(logs, 'worker-old.log')), false);
    const { rows } = await pool.query<{ payload: { file: string } }>("SELECT payload FROM events WHERE type = 'retention.removed'");
    assert.equal(rows[0]!.payload.file, 'worker-old.log');
  });
});

describe('retention rules', () => {
  test('nothing is removed by a path that climbs out of its folder', () => {
    const root = path.join(project.dataDir, 'evidence');
    assert.equal(isInside(root, path.join(root, 'WI-1')), true);
    assert.equal(isInside(root, root), false, 'never the folder of a kind itself');
    assert.equal(isInside(root, path.join(root, '..', 'runs')), false);
    assert.equal(isInside(root, path.join(root, '..', 'evidence-of-another', 'x')), false);
  });

  test('a profile is told what is wrong with its retention', async () => {
    assert.deepEqual(retentionProblems({ evidenceDays: 30, logsDays: 'forever' }), []);
    assert.deepEqual(retentionProblems({}), []);
    assert.match(retentionProblems({ evidenceDays: 0 })[0]!, /retention\.evidenceDays is a whole number of days, 1 or more, or "forever"/);
    assert.match(retentionProblems({ logsDays: '90' })[0]!, /retention\.logsDays is a whole number of days/);
    assert.match(retentionProblems(90)[0]!, /retention is an object/);
    const profile = {
      id: 'demo',
      repository: { path: '/repo', branch: 'main' },
      context: 'A project.',
      dev: { checks: [{ command: 'node', args: ['--test'] }], scopeAllow: ['src/**'], scopeDeny: [], risk: 'R1', effort: 'low', budgetUsd: 1, timeoutMinutes: 10 },
      review: { effort: 'low', budgetUsd: 1, timeoutMinutes: 10 },
      retention: { evidenceDays: 1.5 },
    };
    assert.deepEqual(profileProblems(profile), ['retention.evidenceDays is a whole number of days, 1 or more, or "forever"']);
    await upsertProject(pool, 'demo', { ...project.profile, retention: { evidenceDays: 30 } }, new Date());
  });
});

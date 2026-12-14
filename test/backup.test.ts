// Backup and restore (WP-ADR-025): relocating data directory paths, what a backup copies, and the
// integrity check of a backup against its manifest.
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, test } from 'node:test';
import { relocateDatabase, relocatePath, relocateValue, shouldCopy, verifyBackup } from '../src/backup.ts';
import type { Pool } from '../src/db/pool.ts';
import { getResource, refreshBaseline, setResourceStatus, upsertResource } from '../src/qa/resources.ts';
import { submit } from '../src/queue.ts';
import { SYSTEM } from '../src/events.ts';
import { envelope, openTestPool, resetTables } from './helpers/db.ts';
import { makeProject } from './helpers/project.ts';

describe('relocating paths', () => {
  const FROM = 'C:\\Users\\ana\\Nass\\harness-data';

  test('moves paths under the old data directory, on Windows without case', () => {
    assert.equal(relocatePath('C:\\Users\\ana\\Nass\\harness-data\\projects\\demo', FROM, 'D:\\harness'), 'D:\\harness\\projects\\demo');
    assert.equal(relocatePath('c:/users/ANA/nass/harness-data/evidence/WI-1/x.json', FROM, 'D:\\harness'), 'D:\\harness\\evidence\\WI-1\\x.json');
    assert.equal(relocatePath(FROM, FROM, 'D:\\harness'), 'D:\\harness');
  });

  test('to a Linux NAS, separators change too', () => {
    assert.equal(relocatePath('C:\\Users\\ana\\Nass\\harness-data\\projects\\demo\\src', FROM, '/volume1/harness/'), '/volume1/harness/projects/demo/src');
    assert.equal(relocatePath('/volume1/harness/runs/a.json', '/volume1/harness', '/srv/h'), '/srv/h/runs/a.json');
  });

  test('leaves anything else as it was', () => {
    assert.equal(relocatePath('C:\\Users\\ana\\Nass\\harness-data2\\x', FROM, 'D:\\h'), 'C:\\Users\\ana\\Nass\\harness-data2\\x', 'prefix must end at a separator');
    assert.equal(relocatePath('C:\\Users\\ana\\Desktop\\inventario', FROM, 'D:\\h'), 'C:\\Users\\ana\\Desktop\\inventario');
    assert.equal(relocatePath('wp/WI-1', FROM, 'D:\\h'), 'wp/WI-1');
    assert.equal(relocatePath('/volume1/HARNESS/x', '/volume1/harness', '/srv'), '/volume1/HARNESS/x', 'POSIX paths keep their case');
  });

  test('walks JSON values', () => {
    const moved = relocateValue({ repo: `${FROM}\\projects\\demo`, nested: [{ ref: `${FROM}\\x` }, 3, null], goal: 'keep' }, FROM, 'D:\\h');
    assert.deepEqual(moved, { repo: 'D:\\h\\projects\\demo', nested: [{ ref: 'D:\\h\\x' }, 3, null], goal: 'keep' });
  });
});

test('a backup skips worktrees, experiments and dependencies', () => {
  assert.equal(shouldCopy(''), true);
  assert.equal(shouldCopy('projects/demo/.git/HEAD'), true);
  assert.equal(shouldCopy('evidence/WI-1/manifest.json'), true);
  assert.equal(shouldCopy('workspaces/WI-1/src/a.ts'), false);
  assert.equal(shouldCopy('experiments/pilot2-boot'), false);
  // The marker of an installed suite engine must not travel without the installation it marks.
  assert.equal(shouldCopy('suites/k0lmena/0123456789abcdef/.harness-installed'), false);
  assert.equal(shouldCopy('projects\\mv3\\node_modules\\jest\\package.json'), false);
});

describe('backup integrity', () => {
  let dir: string;
  before(() => {
    dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'harness-backup-')));
    const write = (rel: string, text: string) => {
      fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
      fs.writeFileSync(path.join(dir, rel), text);
    };
    write('db.dump', 'dump');
    write('data/projects/demo/a.txt', 'a');
    const files: Record<string, { sha256: string; bytes: number }> = {};
    for (const rel of ['db.dump', 'data/projects/demo/a.txt']) {
      const content = fs.readFileSync(path.join(dir, rel));
      files[rel] = { sha256: crypto.createHash('sha256').update(content).digest('hex'), bytes: content.length };
    }
    write('manifest.json', JSON.stringify({ format: 1, createdAt: '', sourceDataDir: 'C:\\d', harnessCommit: null, events: { count: 0, lastSeq: 0, lastHash: null }, files }));
  });
  after(() => fs.rmSync(dir, { recursive: true, force: true }));

  test('an intact backup has no problems; a changed, missing or extra file is reported', () => {
    assert.deepEqual(verifyBackup(dir), []);
    fs.writeFileSync(path.join(dir, 'data/projects/demo/a.txt'), 'changed');
    fs.writeFileSync(path.join(dir, 'data/extra.txt'), 'x');
    fs.rmSync(path.join(dir, 'db.dump'));
    assert.deepEqual(verifyBackup(dir).sort(), ['data/extra.txt is not in the manifest', 'data/projects/demo/a.txt does not match its hash', 'db.dump is missing']);
  });
});

describe('refreshing a QA baseline after a merge', () => {
  let pool: Pool;
  before(async () => {
    pool = await openTestPool();
    await resetTables(pool);
  });
  after(async () => pool.end());

  test('moves the baseline to the new head only while the environment is idle', async () => {
    await makeProject(pool, 'demo');
    await upsertResource(pool, { id: 'qa-x', projectId: 'demo', url: 'http://fake', baselineSha: 'old' }, new Date());
    assert.deepEqual(await refreshBaseline(pool, 'qa-x', 'new', new Date()), { from: 'old', to: 'new' });
    assert.equal((await getResource(pool, 'qa-x'))!.baselineSha, 'new');
    assert.deepEqual(await refreshBaseline(pool, 'qa-x', 'new', new Date()), { from: 'new', to: 'new' });
    await setResourceStatus(pool, 'qa-x', 'TESTING', new Date());
    await assert.rejects(refreshBaseline(pool, 'qa-x', 'newer', new Date()), /is TESTING/);
    assert.equal((await getResource(pool, 'qa-x'))!.baselineSha, 'new', 'unchanged while a QA run uses it');
  });
});

describe('relocating the database', () => {
  let pool: Pool;
  before(async () => {
    pool = await openTestPool();
    await resetTables(pool);
  });
  after(async () => pool.end());

  test('state tables move to the new data directory; events and approvals keep their history', async () => {
    const project = await makeProject(pool, 'demo');
    const from = path.dirname(path.dirname(project.profile.repo));
    await submit(pool, envelope('WI-RELOC', { project_id: 'demo', subject: { repo: project.profile.repo, branch: 'b', base: 'x', commit: 'y', diff_sha256: 'z' } }), new Date(), SYSTEM);
    const eventsBefore = (await pool.query<{ payload: unknown }>('SELECT payload FROM events ORDER BY seq')).rows;
    const target = path.join(os.tmpdir(), 'moved-data');

    const changed = await relocateDatabase(pool, from, target);
    assert.equal(changed.projects, 1);
    assert.equal(changed.work_items, 1);
    const profile = (await pool.query<{ profile: { repo: string } }>("SELECT profile FROM projects WHERE id = 'demo'")).rows[0]!.profile;
    assert.equal(profile.repo, relocatePath(project.profile.repo, from, target));
    const moved = (await pool.query<{ envelope: { subject: { repo: string } } }>("SELECT envelope FROM work_items WHERE id = 'WI-RELOC'")).rows[0]!.envelope;
    assert.ok(moved.subject.repo.startsWith(target));
    assert.deepEqual((await pool.query<{ payload: unknown }>('SELECT payload FROM events ORDER BY seq')).rows, eventsBefore, 'events are never rewritten');
    assert.deepEqual(await relocateDatabase(pool, from, target), { projects: 0, work_items: 0, runs: 0, artifacts: 0 }, 'a second pass changes nothing');
  });
});

// QA ports below the Windows dynamic range (WP-ADR-039): winnat may reserve a dynamic port after a
// reboot, and Docker then silently fails to publish it. An environment can also be moved later.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { after, afterEach, before, beforeEach, describe, test } from 'node:test';
import { REPO_ROOT } from '../src/config.ts';
import type { Pool } from '../src/db/pool.ts';
import { acquireLease } from '../src/leases.ts';
import { getProject, upsertProject } from '../src/projects.ts';
import { changeEnvironmentPort, getResource, setResourceStatus, upsertResource, WINDOWS_DYNAMIC_PORTS } from '../src/qa/resources.ts';
import { openTestPool, resetTables } from './helpers/db.ts';
import { makeProject, type TestProject } from './helpers/project.ts';

test('the QA ports of the profiles shipped with the harness are below the dynamic range, and their compose files agree', () => {
  const portOf = (profile: string): number => (JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'profiles', profile, 'profile.json'), 'utf8')) as { qa: { environment: { port: number } } }).qa.environment.port;
  for (const [port, file] of [[portOf('demo-app'), 'pilot/demo-app/compose.qa.yaml'], [portOf('mv3-inventario'), 'profiles/mv3-inventario/compose.qa.yaml']] as const) {
    assert.ok(Number.isInteger(port) && port < WINDOWS_DYNAMIC_PORTS.first, `${port} is inside the dynamic range`);
    assert.ok(fs.readFileSync(path.join(REPO_ROOT, file), 'utf8').includes(`\${QA_PORT:-${port}}`), `${file} defaults to another port than ${port}`);
  }
});

let pool: Pool;
let project: TestProject;
const RESOURCE = 'qa-ports';

before(async () => {
  pool = await openTestPool();
});
after(async () => {
  await pool.end();
});

describe('moving an environment to another port', () => {
  beforeEach(async () => {
    await resetTables(pool);
    project = await makeProject(pool, 'demo', {
      qa: {
        suite: { kind: 'node-test', repo: 'unused', ref: 'pinned' },
        environment: { resourceId: RESOURCE, composeFile: 'compose.qa.yaml', port: 58080, readyPath: '/health/ready', versionPath: '/version', readyTimeoutSeconds: 1 },
      },
    });
    await upsertResource(pool, { id: RESOURCE, projectId: 'demo', url: 'http://127.0.0.1:58080', baselineSha: 'b' }, new Date());
  });
  afterEach(() => project.cleanup());

  test('changes the profile port and the resource URL together', async () => {
    const moved = await changeEnvironmentPort(pool, RESOURCE, 45080, new Date());
    assert.deepEqual(moved, { from: 58080, to: 45080, url: 'http://127.0.0.1:45080' });
    assert.equal((await getProject(pool, 'demo'))?.profile.qa?.environment.port, 45080);
    assert.equal((await getResource(pool, RESOURCE))?.url, 'http://127.0.0.1:45080');
    const { rows } = await pool.query("SELECT payload FROM events WHERE type = 'resource.port_changed'");
    assert.deepEqual([rows[0].payload.from, rows[0].payload.to], [58080, 45080]);
  });

  test('works on a quarantined environment, whose recovery then deploys on the new port', async () => {
    await setResourceStatus(pool, RESOURCE, 'QUARANTINED', new Date());
    assert.equal((await changeEnvironmentPort(pool, RESOURCE, 45103, new Date())).url, 'http://127.0.0.1:45103');
  });

  test('refuses a port Windows may reserve, an environment in use, and one a person deploys', async () => {
    await assert.rejects(changeEnvironmentPort(pool, RESOURCE, 58081, new Date()), /inside the Windows dynamic range/);
    await assert.rejects(changeEnvironmentPort(pool, RESOURCE, 80, new Date()), /not a port the harness can publish/);
    await setResourceStatus(pool, RESOURCE, 'TESTING', new Date());
    await assert.rejects(changeEnvironmentPort(pool, RESOURCE, 45080, new Date()), /is TESTING: move it when it is not in use/);
    await setResourceStatus(pool, RESOURCE, 'AVAILABLE', new Date());
    await acquireLease(pool, { kind: 'resource', targetId: RESOURCE, holder: { kind: 'human', id: 'operator' }, term: { maxUntil: new Date(Date.now() + 60_000) }, now: new Date() });
    await assert.rejects(changeEnvironmentPort(pool, RESOURCE, 45080, new Date()), /has an open lease/);
    await pool.query("UPDATE leases SET status = 'released'");
    await upsertProject(pool, 'demo', { ...project.profile, qa: { suite: { kind: 'node-test', repo: 'unused', ref: 'pinned' }, environment: { resourceId: RESOURCE, readyPath: '/health/ready', versionPath: '/version', readyTimeoutSeconds: 1, manual: { steps: ['by hand'] } } } }, new Date());
    await assert.rejects(changeEnvironmentPort(pool, RESOURCE, 45080, new Date()), /not deployed by the harness/);
  });
});

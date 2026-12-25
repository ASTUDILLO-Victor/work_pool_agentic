// What a worker can actually do (WP-ADR-040): detected on the machine, narrowed by a person if they
// want, recorded, and the only thing it claims items with.
import assert from 'node:assert/strict';
import { after, before, beforeEach, describe, test } from 'node:test';
import { detectCapabilities, effectiveCapabilities, type Probe } from '../src/capabilities.ts';
import type { Pool } from '../src/db/pool.ts';
import { qaRequirements } from '../src/handlers/followups.ts';
import type { Project } from '../src/projects.ts';
import { FakeProvider } from '../src/provider/fake.ts';
import { getWorkItem, submit } from '../src/queue.ts';
import { runWorker } from '../src/worker.ts';
import { listWorkers, registerWorker, uncoveredRequirements } from '../src/workers.ts';
import { envelope, openTestPool, resetTables } from './helpers/db.ts';
import { context } from './helpers/project.ts';

/** A machine whose tools answer as listed; anything not listed is not installed. */
const machine = (answers: Record<string, { ok: boolean; stdout?: string }>): Probe => (command, args) => {
  const answer = answers[`${command} ${args[0]}`] ?? { ok: false };
  return { ok: answer.ok, stdout: answer.stdout ?? '', stderr: answer.ok ? '' : 'ENOENT' };
};
const FULL = {
  'git --version': { ok: true, stdout: 'git version 2.47.1.windows.1' },
  'docker info': { ok: true, stdout: '28.3.2' },
  'claude auth': { ok: true, stdout: JSON.stringify({ loggedIn: true, authMethod: 'claude.ai' }) },
  'claude --version': { ok: true, stdout: '2.1.0 (Claude Code)' },
};

describe('detecting capabilities', () => {
  test('a machine with everything running has every capability, with its versions', () => {
    const detected = detectCapabilities(machine(FULL));
    assert.deepEqual(detected.capabilities, ['git', 'docker', 'provider:anthropic']);
    assert.equal(detected.versions.git, '2.47.1.windows.1');
    assert.equal(detected.versions.docker, '28.3.2');
    assert.equal(detected.versions.claude, '2.1.0 (Claude Code)');
    assert.deepEqual(detected.missing, {});
  });

  test('Docker installed but stopped, or Claude Code without a session, is a capability missing, with why', () => {
    const detected = detectCapabilities(machine({ ...FULL, 'docker info': { ok: false }, 'claude auth': { ok: false, stdout: JSON.stringify({ loggedIn: false }) } }));
    assert.deepEqual(detected.capabilities, ['git']);
    assert.deepEqual(detected.missing, { docker: 'the Docker service does not answer', 'provider:anthropic': 'Claude Code has no session' });
  });

  test('a person can narrow the list, never widen it', () => {
    const detected = detectCapabilities(machine({ ...FULL, 'docker info': { ok: false } }));
    assert.deepEqual(effectiveCapabilities(detected).capabilities, ['git', 'provider:anthropic']);
    assert.deepEqual(effectiveCapabilities(detected, ['git']).capabilities, ['git'], 'kept away from agent runs');
    const widened = effectiveCapabilities(detected, ['git', 'docker', 'gpu']);
    assert.deepEqual(widened.capabilities, ['git']);
    assert.deepEqual(widened.warnings, ['docker was declared but not found (the Docker service does not answer): left out', 'unknown capability gpu: known ones are provider:anthropic, git, docker']);
  });
});

test('QA needs Docker only when the harness deploys the environment', () => {
  const project = (manual: boolean) => ({ id: 'p', profile: { qa: { environment: manual ? { manual: { steps: [] } } : { composeFile: 'c', port: 1 } } } }) as unknown as Project;
  assert.deepEqual(qaRequirements(project(false)), ['docker', 'git']);
  assert.deepEqual(qaRequirements(project(true)), ['git']);
});

let pool: Pool;
before(async () => {
  pool = await openTestPool();
});
after(async () => {
  await pool.end();
});

describe('a worker and its capabilities', () => {
  beforeEach(async () => {
    await resetTables(pool);
  });

  test('claims only what it can do, records what it has, and takes more once it detects more', async () => {
    await submit(pool, envelope('NEEDS-DOCKER', { type: 'maintenance', requires: ['docker'] }), new Date());
    const ctx = context(pool, new FakeProvider(), 'unused');
    const first = await runWorker(ctx, { pools: ['dev'], capabilities: ['git'], versions: { git: '2.47' }, mode: 'once', pollMs: 10 });
    assert.equal(first.processed, 0, 'no Docker: the item is not for this worker');
    assert.equal((await getWorkItem(pool, 'NEEDS-DOCKER'))?.status, 'queued');
    const registered = (await listWorkers(pool))[0]!;
    assert.deepEqual([registered.capabilities, registered.versions], [['git'], { git: '2.47' }]);

    // Docker Desktop started meanwhile: the next detection finds it.
    const second = await runWorker(ctx, { pools: ['dev'], capabilities: ['git'], redetect: () => ({ capabilities: ['git', 'docker'], versions: { git: '2.47', docker: '28.3' } }), redetectEveryMs: 0, mode: 'once', pollMs: 10 });
    assert.equal(second.processed, 1);
    assert.deepEqual((await listWorkers(pool))[0]!.capabilities, ['git', 'docker']);
  });

  test('queued work no live worker can take is pointed out; work waiting for a person is not', async () => {
    await registerWorker(pool, { workerId: 'no-docker', host: 'h', pid: 1, capabilities: ['git', 'provider:anthropic'] }, new Date());
    await submit(pool, envelope('QA-1', { type: 'qa', pool: 'qa', requires: ['docker', 'git'] }), new Date());
    await submit(pool, envelope('QA-2', { type: 'qa', pool: 'qa', requires: ['docker', 'git'] }), new Date());
    await submit(pool, envelope('DEV-1', { requires: ['provider:anthropic', 'git'] }), new Date());
    await submit(pool, envelope('OK-1', { type: 'approval', pool: 'human', requires: ['docker'] }), new Date());
    assert.deepEqual(await uncoveredRequirements(pool, new Date()), [{ requires: ['docker', 'git'], lacking: ['docker'], items: ['QA-1', 'QA-2'] }]);

    await registerWorker(pool, { workerId: 'with-docker', host: 'h', pid: 2, capabilities: ['git', 'docker'] }, new Date());
    assert.deepEqual(await uncoveredRequirements(pool, new Date()), []);
  });
});

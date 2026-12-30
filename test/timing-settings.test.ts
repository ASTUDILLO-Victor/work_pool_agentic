// The times a machine and a project may set (WORK-POOL-AGENT.md section 6.3; WP-ADR-059): how often a
// worker renews its leases and when one expires, how long a person's lease lasts, and how long the
// tests of a run may take. No database: these are rules and one real, short run.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, test } from 'node:test';
import { ConfigError, DEFAULT_HEARTBEAT_SECONDS, DEFAULT_LEASE_TTL_SECONDS, leaseTiming, loadConfig } from '../src/config.ts';
import { git } from '../src/git.ts';
import { deriveQaVerdict } from '../src/handlers/verdicts.ts';
import { profileProblems } from '../src/profile-file.ts';
import { NodeTestSuiteAdapter } from '../src/qa/suite-node-test.ts';
import { ALIVE_WINDOW_MS } from '../src/workers.ts';

describe('the lease timing of a worker', () => {
  test('without a word in the env file, the initial values: a heartbeat every 30 s and a lease of 180 s', () => {
    assert.deepEqual(leaseTiming(undefined, undefined), { heartbeatSeconds: 30, leaseTtlSeconds: 180 });
    assert.deepEqual([DEFAULT_HEARTBEAT_SECONDS, DEFAULT_LEASE_TTL_SECONDS], [30, 180]);
    assert.ok(DEFAULT_HEARTBEAT_SECONDS * 1000 * 3 <= ALIVE_WINDOW_MS, 'a worker is taken for alive through three heartbeats');
  });

  test('a machine may set its own, as long as a lease survives two missed heartbeats', () => {
    assert.deepEqual(leaseTiming('10', '60'), { heartbeatSeconds: 10, leaseTtlSeconds: 60 });
    assert.deepEqual(leaseTiming('10', undefined), { heartbeatSeconds: 10, leaseTtlSeconds: 180 }, 'the expiry keeps its own default');
    assert.deepEqual(leaseTiming(undefined, '600'), { heartbeatSeconds: 30, leaseTtlSeconds: 600 });
    assert.throws(() => leaseTiming('10', '20'), (error: Error) => error instanceof ConfigError && /HARNESS_LEASE_TTL_SECONDS is a whole number from 30 \(three heartbeats of 10 s\) to 3600: 20/.test(error.message));
    assert.throws(() => leaseTiming('60', undefined), /HARNESS_HEARTBEAT_SECONDS is a whole number from 5 to 30: 60/, 'slower than that, a live worker would look silent');
    assert.throws(() => leaseTiming('2', undefined), /HARNESS_HEARTBEAT_SECONDS/);
    assert.throws(() => leaseTiming('soon', undefined), /HARNESS_HEARTBEAT_SECONDS/);
    assert.throws(() => leaseTiming(undefined, '86400'), /HARNESS_LEASE_TTL_SECONDS/);
    assert.throws(() => leaseTiming(undefined, '90.5'), /HARNESS_LEASE_TTL_SECONDS/);
  });

  test('the configuration of the machine carries them', () => {
    const env = { HARNESS_ENV_FILE: path.join(os.tmpdir(), 'no-such-harness.env'), HARNESS_PG_PASSWORD: 'x', HARNESS_DATA_DIR: os.tmpdir() };
    assert.deepEqual([loadConfig(env).heartbeatSeconds, loadConfig(env).leaseTtlSeconds], [30, 180]);
    const tuned = loadConfig({ ...env, HARNESS_HEARTBEAT_SECONDS: '15', HARNESS_LEASE_TTL_SECONDS: '120' });
    assert.deepEqual([tuned.heartbeatSeconds, tuned.leaseTtlSeconds], [15, 120]);
    assert.throws(() => loadConfig({ ...env, HARNESS_LEASE_TTL_SECONDS: '10' }), ConfigError);
  });
});

describe('the times a project sets', () => {
  const profile = (suite: Record<string, unknown>, manual?: Record<string, unknown>) => ({
    id: 'demo',
    repository: { path: '/repo', branch: 'main' },
    context: 'A project.',
    dev: { checks: [{ command: 'node', args: ['--test'] }], scopeAllow: ['src/**'], scopeDeny: [], risk: 'R1', effort: 'low', budgetUsd: 1, timeoutMinutes: 10 },
    review: { effort: 'low', budgetUsd: 1, timeoutMinutes: 10 },
    qa: {
      suite: { repo: '/suite', ref: 'HEAD', ...suite },
      environment: manual
        ? { resourceId: 'qa', url: 'https://qa.example.com', readyPath: '/ready', versionPath: '/version', readyTimeoutSeconds: 60, manual }
        : { resourceId: 'qa', composeFile: 'compose.yaml', port: 4000, readyPath: '/ready', versionPath: '/version', readyTimeoutSeconds: 60 },
    },
  });

  test('how long the tests may run, and how long a person holds the environment', () => {
    assert.deepEqual(profileProblems(profile({ kind: 'node-test', timeoutMinutes: 90 })), []);
    assert.deepEqual(profileProblems(profile({ kind: 'k0lmena', profile: 'web', timeoutMinutes: 45 }, { steps: ['Deploy ${COMMIT}'], requestHours: 8, deployMinutes: 180 })), []);
    assert.match(profileProblems(profile({ kind: 'node-test', timeoutMinutes: 0 }))[0]!, /qa\.suite\.timeoutMinutes is a number of minutes, up to 600/);
    assert.match(profileProblems(profile({ kind: 'k0lmena', profile: 'api', timeoutMinutes: 6000 }))[0]!, /qa\.suite\.timeoutMinutes/);
    assert.match(profileProblems(profile({ kind: 'node-test' }, { steps: ['Deploy'], requestHours: 0 }))[0]!, /manual\.requestHours is a positive number/);
    assert.match(profileProblems(profile({ kind: 'node-test' }, { steps: ['Deploy'], deployMinutes: 'two hours' }))[0]!, /manual\.deployMinutes is a positive number/);
  });

  test('tests that outlast the time their project gives them are stopped, and the run does not pass', async () => {
    const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'harness-timing-')));
    try {
      const repo = path.join(dir, 'suite');
      fs.mkdirSync(repo);
      fs.writeFileSync(path.join(repo, 'slow.test.js'), "const test = require('node:test');\ntest('never ends', () => new Promise(() => setInterval(() => undefined, 1000)));\n");
      git(repo, 'init', '-q', '-b', 'main');
      git(repo, 'add', '-A');
      git(repo, 'commit', '-q', '-m', 'suite');
      const started = Date.now();
      const result = await new NodeTestSuiteAdapter().run({ kind: 'node-test', repo, ref: git(repo, 'rev-parse', 'HEAD'), timeoutMinutes: 0.05 }, 'http://fake', path.join(dir, 'work'));
      assert.equal(result.exitCode, null, 'stopped, not finished');
      assert.ok(Date.now() - started < 60_000, 'after 3 seconds, not after the default 15 minutes');
      const verdict = deriveQaVerdict({ deployOk: true, ready: true, level: 'MACHINE_VERIFIED', healthyAfter: true, suite: result });
      assert.notEqual(verdict.verdict, 'PASSED');
      assert.equal(fs.existsSync(path.join(dir, 'work')), false, 'the checkout is given back');
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

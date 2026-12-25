// Recovery a person starts (WP-ADR-036): a quarantined environment goes back to AVAILABLE only when the
// harness proves its baseline runs and answers, or on a person's recorded word; an expired lease is
// recovered only when its worker is gone.
import assert from 'node:assert/strict';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { after, afterEach, before, beforeEach, describe, test } from 'node:test';
import type { Pool } from '../src/db/pool.ts';
import { verifyChain, type Actor } from '../src/events.ts';
import { acquireLease, activeLease, expireLeases } from '../src/leases.ts';
import { upsertProject } from '../src/projects.ts';
import type { DeployAdapter, DeployResult, Verification } from '../src/qa/adapters.ts';
import { getResource, setResourceStatus, upsertResource } from '../src/qa/resources.ts';
import { claimNext, getWorkItem, submit } from '../src/queue.ts';
import { recoverLeases, recoverResource, resourceOverview, type RecoveryOptions } from '../src/recovery.ts';
import { registerWorker } from '../src/workers.ts';
import { openTestPool, resetTables } from './helpers/db.ts';
import { devEnvelope, makeProject, type TestProject } from './helpers/project.ts';

let pool: Pool;
let project: TestProject;
const RESOURCE = 'qa-recover';
const BASELINE = 'ba5e'.repeat(10);
const PERSON = 'owner';
const person: Actor = { kind: 'human', id: PERSON };

before(async () => {
  pool = await openTestPool();
});
after(async () => {
  await pool.end();
});
beforeEach(async () => {
  await resetTables(pool);
  project = await makeProject(pool, 'demo', {
    qa: {
      suite: { kind: 'node-test', repo: 'unused', ref: 'pinned' },
      environment: { resourceId: RESOURCE, composeFile: 'compose.qa.yaml', port: 1, readyPath: '/health/ready', versionPath: '/version', readyTimeoutSeconds: 1 },
    },
  });
  await upsertResource(pool, { id: RESOURCE, projectId: 'demo', url: 'http://fake', baselineSha: BASELINE }, new Date());
  await setResourceStatus(pool, RESOURCE, 'QUARANTINED', new Date(), { kind: 'system', id: 'test' }, { note: 'the baseline could not be restored after QA QA-1' });
});
afterEach(() => project.cleanup());

class FakeDeploy implements DeployAdapter {
  readonly name = 'fake-deploy';
  readonly deployed: string[] = [];
  private readonly behavior: { fail?: boolean; reports?: string };
  constructor(behavior: { fail?: boolean; reports?: string } = {}) {
    this.behavior = behavior;
  }
  async deploy(_: unknown, __: string, commit: string): Promise<DeployResult> {
    this.deployed.push(commit);
    return { ok: !this.behavior.fail, durationMs: 1, outputTail: this.behavior.fail ? 'npm error code E402\nnpm error 402 Payment Required' : '' };
  }
  async verify(_: unknown, commit: string): Promise<Verification> {
    const reported = this.behavior.reports ?? commit;
    return { ready: true, level: reported === commit ? 'MACHINE_VERIFIED' : 'UNVERIFIED', reportedCommit: reported, version: { commit: reported } };
  }
  async healthy(): Promise<boolean> {
    return true;
  }
  async logs(): Promise<string> {
    return '';
  }
}

const options = (deploy: DeployAdapter, extra: Partial<RecoveryOptions> = {}): RecoveryOptions => ({ person: PERSON, deploy, dataDir: project.dataDir, now: () => new Date(), ...extra });
const recoveryEvents = async () => (await pool.query("SELECT payload FROM events WHERE type = 'resource.recovery' ORDER BY seq")).rows.map((r) => r.payload);

describe('recovering a quarantined environment', () => {
  test('the harness deploys the baseline again, verifies it, and only then makes the environment available', async () => {
    const deploy = new FakeDeploy();
    const result = await recoverResource(pool, RESOURCE, options(deploy, { note: 'npm answers again' }));
    assert.equal(result.ok, true);
    assert.deepEqual(deploy.deployed, [BASELINE]);
    const resource = await getResource(pool, RESOURCE);
    assert.equal(resource?.status, 'AVAILABLE');
    assert.equal(resource?.deployedSha, BASELINE);
    assert.equal(await activeLease(pool, 'resource', RESOURCE), null, 'the recovery lease is released');
    assert.deepEqual((await recoveryEvents()).map((p) => [p.ok, p.forced, p.level, p.note]), [[true, false, 'MACHINE_VERIFIED', 'npm answers again']]);
    assert.equal((await resourceOverview(pool, RESOURCE))[0]?.note, `recovered by ${PERSON}`);
    assert.equal((await verifyChain(pool)).ok, true);
  });

  test('a baseline that does not deploy, or runs another version, keeps the quarantine and says why', async () => {
    const failed = await recoverResource(pool, RESOURCE, options(new FakeDeploy({ fail: true })));
    assert.equal(failed.ok, false);
    assert.match(failed.reasons[0]!, /could not be deployed: npm error code E402 \| npm error 402 Payment Required/);
    assert.equal((await getResource(pool, RESOURCE))?.status, 'QUARANTINED');
    assert.equal(await activeLease(pool, 'resource', RESOURCE), null);
    assert.match(String((await resourceOverview(pool, RESOURCE))[0]?.note), /^recovery failed: the baseline could not be deployed/);

    const other = await recoverResource(pool, RESOURCE, options(new FakeDeploy({ reports: 'f00d'.repeat(10) })));
    assert.equal(other.ok, false);
    assert.match(other.reasons[0]!, /verified as UNVERIFIED \(reported f00d.*\), and it needs MACHINE_VERIFIED/);
  });

  test('only a quarantined environment, and not while someone holds it', async () => {
    await setResourceStatus(pool, RESOURCE, 'AVAILABLE', new Date());
    await assert.rejects(recoverResource(pool, RESOURCE, options(new FakeDeploy())), /is AVAILABLE: only a quarantined environment/);
    await setResourceStatus(pool, RESOURCE, 'QUARANTINED', new Date());
    await acquireLease(pool, { kind: 'resource', targetId: RESOURCE, holder: { kind: 'worker', id: 'gone' }, term: { ttlSeconds: 1 }, now: new Date() });
    await expireLeases(pool, new Date(Date.now() + 60_000));
    await assert.rejects(recoverResource(pool, RESOURCE, options(new FakeDeploy())), /expired lease .* recover it first with lease recover/);
  });

  test('a person may release it without proof, on a recorded note; never without one', async () => {
    const deploy = new FakeDeploy();
    await assert.rejects(recoverResource(pool, RESOURCE, options(deploy, { force: true })), /--force needs --note/);
    const result = await recoverResource(pool, RESOURCE, options(deploy, { force: true, note: 'checked the container by hand: baseline 1.4.2 running' }));
    assert.equal(result.forced, true);
    assert.deepEqual(deploy.deployed, [], 'nothing deployed');
    assert.equal((await getResource(pool, RESOURCE))?.status, 'AVAILABLE');
    assert.match(String((await resourceOverview(pool, RESOURCE))[0]?.note), /without verification: checked the container by hand/);
    assert.equal((await recoveryEvents())[0].forced, true);
  });

  test('an environment a person deploys: they restore it, give the commit, and the harness checks it', async () => {
    const reported = { commit: BASELINE };
    const server = http.createServer((request, response) => {
      if (request.url === '/health/ready') response.writeHead(200).end('ok');
      else response.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(reported));
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    try {
      const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
      await upsertProject(pool, 'demo', { ...project.profile, qa: { suite: { kind: 'node-test', repo: 'unused', ref: 'pinned' }, environment: { resourceId: RESOURCE, readyPath: '/health/ready', versionPath: '/version', readyTimeoutSeconds: 1, manual: { steps: ['by hand'] } } } }, new Date());
      await upsertResource(pool, { id: RESOURCE, projectId: 'demo', url, baselineSha: BASELINE }, new Date());
      const deploy = new FakeDeploy();
      await assert.rejects(recoverResource(pool, RESOURCE, options(deploy)), /deployed by a person: restore ba5eba5eba5e with its runbook, then give --commit/);
      reported.commit = 'f00d'.repeat(10);
      assert.equal((await recoverResource(pool, RESOURCE, options(deploy, { commit: BASELINE.slice(0, 8) }))).ok, false);
      reported.commit = BASELINE;
      const result = await recoverResource(pool, RESOURCE, options(deploy, { commit: BASELINE.slice(0, 8) }));
      assert.equal(result.ok, true);
      assert.deepEqual(deploy.deployed, [], 'the harness never deploys a manual environment');
      assert.equal((await getResource(pool, RESOURCE))?.status, 'AVAILABLE');
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
});

describe('recovering the expired leases of a dead worker', () => {
  async function deadWorkerHolding(workerId: string): Promise<void> {
    await setResourceStatus(pool, RESOURCE, 'TESTING', new Date());
    await submit(pool, devEnvelope('WI-1'), new Date());
    const claimed = await claimNext(pool, { workerId, capabilities: ['provider:anthropic', 'git'], pools: ['dev'], ttlSeconds: 60, now: new Date() });
    assert.ok(claimed);
    await acquireLease(pool, { kind: 'resource', targetId: RESOURCE, ownerItemId: 'WI-1', holder: { kind: 'worker', id: workerId }, term: { ttlSeconds: 60 }, now: new Date() });
    await expireLeases(pool, new Date(Date.now() + 3_600_000));
  }

  test('its items go back to the queue and its environment to quarantine', async () => {
    await deadWorkerHolding('gone-worker');
    await assert.rejects(recoverLeases(pool, { holderId: 'gone-worker' }, '', new Date(), person), /needs --note/);
    const notes = await recoverLeases(pool, { holderId: 'gone-worker' }, 'the laptop rebooted during the night', new Date(), person);
    assert.deepEqual(notes, ['recovered WI-1: back to queued', `quarantined ${RESOURCE}: its run was interrupted`]);
    assert.equal((await getWorkItem(pool, 'WI-1'))?.status, 'queued');
    assert.equal((await getResource(pool, RESOURCE))?.status, 'QUARANTINED');
    assert.match(String((await resourceOverview(pool, RESOURCE))[0]?.note), new RegExp(`recovered by ${PERSON}: the laptop rebooted.*resource recover ${RESOURCE}`));
    const { rows } = await pool.query("SELECT status FROM leases WHERE holder_id = 'gone-worker'");
    assert.deepEqual(rows.map((r) => r.status), ['revoked', 'revoked']);
    await assert.rejects(recoverLeases(pool, { holderId: 'gone-worker' }, 'again', new Date(), person), /No expired lease of gone-worker/);
  });

  test('refused while the worker still reports itself alive, and for a lease that is not expired', async () => {
    await deadWorkerHolding('busy-worker');
    await registerWorker(pool, { workerId: 'busy-worker', host: 'here', pid: 1 }, new Date());
    await assert.rejects(recoverLeases(pool, { holderId: 'busy-worker' }, 'looks stuck', new Date(), person), /busy-worker still reports itself alive/);
    const active = await acquireLease(pool, { kind: 'resource', targetId: 'other-target', holder: { kind: 'worker', id: 'x' }, term: { ttlSeconds: 600 }, now: new Date() });
    await assert.rejects(recoverLeases(pool, { leaseId: active!.leaseId }, 'why not', new Date(), person), /is active: only an expired lease is recovered/);
  });
});

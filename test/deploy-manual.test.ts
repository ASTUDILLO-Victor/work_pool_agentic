// The manual deployment adapter (WP-ADR-033): a person deploys, the harness requests, holds, checks
// and records. The environment is a real HTTP server whose answers each test sets; the operator is
// the test calling the same functions the `deploy` commands call.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import path from 'node:path';
import { after, afterEach, before, beforeEach, describe, test } from 'node:test';
import type { Pool } from '../src/db/pool.ts';
import { verifyChain, type Actor } from '../src/events.ts';
import { git } from '../src/git.ts';
import { deploymentAskOf, type Subject } from '../src/handlers/followups.ts';
import { handleQa } from '../src/handlers/qa.ts';
import { deriveQaVerdict } from '../src/handlers/verdicts.ts';
import { activeLease, releaseLease, StaleFencingTokenError } from '../src/leases.ts';
import { notificationsFor } from '../src/notify.ts';
import { upsertProject, type ProjectProfile, type QaProfile } from '../src/projects.ts';
import { FakeProvider } from '../src/provider/fake.ts';
import { minimumLevelFor, type DeployAdapter, type SuiteAdapter, type SuiteResult } from '../src/qa/adapters.ts';
import { cancelDeployment, claimDeployment, expireDeploymentRequests, manualLevel, openDeployments, reportDeployment, sameCommit, type OperatorReport } from '../src/qa/deploy-manual.ts';
import { verifyEvidence } from '../src/qa/evidence.ts';
import { getResource, upsertResource } from '../src/qa/resources.ts';
import { pendingNamespaces } from '../src/qa/test-data.ts';
import { claimNext, getWorkItem, listItems, submit, type Risk, type WorkItem, type WorkItemEnvelope } from '../src/queue.ts';
import { recoverResource } from '../src/recovery.ts';
import { openTestPool, resetTables } from './helpers/db.ts';
import { context, makeProject, type TestProject } from './helpers/project.ts';

let pool: Pool;
let project: TestProject;
let server: http.Server;
let url: string;
let commit: string;
const RESOURCE = 'qa-manual';
const BASELINE = 'ba5e'.repeat(10);
const OPERATOR = 'operator';
const operatorActor: Actor = { kind: 'human', id: OPERATOR };

/** What the deployed application answers. */
const app = { ready: true, version: true, commit: '' };

before(async () => {
  pool = await openTestPool();
  server = http.createServer((request, response) => {
    if (request.url === '/health/ready' && app.ready) {
      response.writeHead(200).end('ok');
    } else if (request.url === '/version' && app.ready && app.version) {
      response.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ application: 'demo', commit: app.commit }));
    } else {
      response.writeHead(app.ready ? 404 : 503).end();
    }
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
after(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
  await pool.end();
});

function qaProfile(extra: Partial<QaProfile> = {}): QaProfile {
  return {
    suite: { kind: 'node-test', repo: 'unused', ref: 'pinned-ref' },
    environment: { resourceId: RESOURCE, readyPath: '/health/ready', versionPath: '/version', readyTimeoutSeconds: 1, manual: { steps: ['Deploy ${COMMIT} of ${BRANCH} by hand on ${URL}'] } },
    ...extra,
  };
}

async function reprofile(extra: Partial<QaProfile>): Promise<void> {
  const profile: ProjectProfile = { ...project.profile, qa: qaProfile(extra) };
  await upsertProject(pool, 'demo', profile, new Date());
}

/** A manual environment is never deployed by the harness: this adapter fails the test if it is used. */
class NoDeploy implements DeployAdapter {
  readonly name = 'must-not-deploy';
  async deploy(): Promise<never> {
    throw new Error('the harness deployed a manual environment');
  }
  async verify(): Promise<never> {
    throw new Error('the harness deployed a manual environment');
  }
  async healthy(): Promise<boolean> {
    return true;
  }
  async logs(): Promise<string> {
    return '';
  }
}

class FakeSuite implements SuiteAdapter {
  readonly name = 'fake-suite';
  runs = 0;
  async run(): Promise<SuiteResult> {
    this.runs++;
    return { exitCode: 0, total: 3, passed: 3, failed: 0, skipped: 0, failures: [], reports: [{ name: 'junit.xml', kind: 'junit', content: '<testsuites/>' }], output: 'all good', durationMs: 1 };
  }
}

function subject(): Subject {
  return { repo: project.repo, branch: 'main', base: commit, commit, diff_sha256: '0'.repeat(64) };
}

function qaEnvelope(id: string, risk: Risk = 'R1'): WorkItemEnvelope {
  return {
    id,
    type: 'qa',
    pool: 'qa',
    project_id: 'demo',
    risk,
    idempotency_key: `demo:qa:${id}`,
    goal: 'Validate the change in the QA environment a person deploys',
    inputs: [{ kind: 'commit', ...subject() }],
    scope: { allow: ['src/**'] },
    requires: ['docker', 'git'],
    deliverable: { kind: 'verdict' },
    budget: { minutes_max: 30, on_exceed: 'abort' },
    resource_id: RESOURCE,
    subject: subject(),
    checks: [{ command: 'node', args: ['--test'] }],
  };
}

const claimQa = () => claimNext(pool, { workerId: 'test-worker', capabilities: ['docker', 'git'], pools: ['qa'], ttlSeconds: 120, now: new Date() });

/** One worker turn on the next QA item; returns its id. */
async function workerTurn(suite = new FakeSuite()): Promise<string> {
  const claimed = await claimQa();
  assert.ok(claimed, 'a QA item should be eligible');
  await handleQa({ ...context(pool, new FakeProvider(), project.dataDir), qa: { deploy: new NoDeploy(), suites: { 'node-test': suite } } }, claimed.item, claimed.lease);
  return claimed.item.id;
}

const item = async (id: string): Promise<WorkItem> => (await getWorkItem(pool, id))!;
const children = async (id: string): Promise<WorkItem[]> => (await listItems(pool, { rootId: id })).filter((i) => i.parentId === id);
const requestOf = async (qaId: string, purpose: 'candidate' | 'restore'): Promise<WorkItem> => {
  const found = (await children(qaId)).find((child) => child.type === 'deploy_request' && deploymentAskOf(child)?.purpose === purpose);
  assert.ok(found, `QA ${qaId} has a ${purpose} request`);
  return found;
};
const claim = (id: string, who = OPERATOR) => claimDeployment(pool, id, who, new Date(), { kind: 'human', id: who });
const report = (id: string, values: Partial<OperatorReport>) => reportDeployment(pool, id, { operator: OPERATOR, outcome: 'deployed', ...values }, new Date(), operatorActor);

describe('manual deployment', () => {
  beforeEach(async () => {
    await resetTables(pool);
    Object.assign(app, { ready: true, version: true, commit: BASELINE });
    project = await makeProject(pool, 'demo', { qa: qaProfile() });
    commit = git(project.repo, 'rev-parse', 'main');
    await upsertResource(pool, { id: RESOURCE, projectId: 'demo', url, baselineSha: BASELINE }, new Date());
  });
  afterEach(() => project.cleanup());

  test('request, claim, report, test, restore: the environment is held for the QA item from claim to restore', async () => {
    await submit(pool, qaEnvelope('QA-1'), new Date());
    await workerTurn();
    const waiting = await item('QA-1');
    assert.equal(waiting.status, 'waiting_dependency');
    assert.equal(waiting.attempts, 0, 'waiting on a person is not a failed attempt');

    const request = await requestOf('QA-1', 'candidate');
    assert.equal(request.pool, 'ops', 'no worker takes it');
    assert.equal(request.status, 'queued');
    const ask = deploymentAskOf(request)!;
    assert.equal(ask.commit, commit);
    const manifest = JSON.parse(fs.readFileSync(path.join(ask.package_dir, 'deployment-request.json'), 'utf8'));
    assert.equal(manifest.source_control.commit_sha, commit, 'the exact commit, never "the branch" (DEP-001)');
    assert.equal(manifest.deployment.mode, 'human_out_of_band');
    const steps = fs.readFileSync(path.join(ask.package_dir, 'deployment-steps.md'), 'utf8');
    assert.ok(steps.includes(`Deploy ${commit} of main by hand on ${url}`), steps);
    assert.ok(steps.includes(`deploy done ${request.id} --commit`));
    assert.equal((await getResource(pool, RESOURCE))?.status, 'AVAILABLE', 'a request waiting for a person does not hold the environment');
    assert.equal(await activeLease(pool, 'resource', RESOURCE), null);
    assert.deepEqual((await openDeployments(pool)).map((open) => [open.item.id, open.claimedBy]), [[request.id, null]], 'it waits in the operator inbox (DEP-002)');
    assert.equal(await claimQa(), null, 'nothing for a worker while the item waits');

    const claimed = await claim(request.id);
    assert.ok(claimed.claimed);
    assert.deepEqual(claimed.lease.holder, { kind: 'human', id: OPERATOR }, 'the claim takes the environment (DEP-003)');
    assert.equal(claimed.lease.ownerItemId, 'QA-1');
    assert.ok(claimed.steps.includes('## Steps'));
    assert.equal((await getResource(pool, RESOURCE))?.status, 'DEPLOYING');

    app.commit = commit;
    const done = await report(request.id, { commit: commit.slice(0, 8), note: 'deployed with the usual script', log: 'step 1 ok\nstep 2 ok' });
    assert.equal(done.verification.level, 'MACHINE_VERIFIED', 'the application reports the commit (DEP-006)');
    assert.equal(done.ok, true);
    assert.equal((await item(request.id)).verdict, 'PASSED');
    assert.equal((await item('QA-1')).status, 'queued');
    assert.equal((await getResource(pool, RESOURCE))?.status, 'READY');

    const suite = new FakeSuite();
    await workerTurn(suite);
    const tested = await item('QA-1');
    assert.equal(tested.verdict, 'PASSED');
    assert.equal(suite.runs, 1);
    assert.equal((await children('QA-1')).find((child) => child.type === 'approval')?.envelope.note?.toString().startsWith('QA passed'), true);

    const restore = await requestOf('QA-1', 'restore');
    assert.equal(deploymentAskOf(restore)?.commit, BASELINE);
    const waitingLease = (await activeLease(pool, 'resource', RESOURCE))!;
    assert.equal(waitingLease.holder.id, `unclaimed:${restore.id}`, 'the environment stays reserved for its restore');
    assert.ok(waitingLease.fencingToken > claimed.lease.fencingToken);
    await assert.rejects(releaseLease(pool, claimed.lease.leaseId, claimed.lease.fencingToken, new Date()), StaleFencingTokenError, 'a late command with the operator token is refused');
    assert.equal((await getResource(pool, RESOURCE))?.status, 'RESTORING');
    await submit(pool, qaEnvelope('QA-2'), new Date());
    assert.equal(await claimQa(), null, 'no other QA until the baseline is back');

    assert.ok((await claim(restore.id)).claimed);
    app.commit = BASELINE;
    const restored = await report(restore.id, { commit: BASELINE });
    assert.equal(restored.ok, true);
    const resource = await getResource(pool, RESOURCE);
    assert.equal(resource?.status, 'AVAILABLE');
    assert.equal(resource?.deployedSha, BASELINE);
    assert.equal(await activeLease(pool, 'resource', RESOURCE), null);

    const { rows } = await pool.query('SELECT purpose, adapter, verification_level, ok, details FROM qa_deployments ORDER BY id');
    assert.deepEqual(rows.map((r) => [r.purpose, r.adapter, r.verification_level, r.ok, r.details.operator]), [
      ['candidate', 'manual', 'MACHINE_VERIFIED', true, OPERATOR],
      ['restore', 'manual', 'MACHINE_VERIFIED', true, OPERATOR],
    ], 'each deployment with the identity of who did it (DEP-005)');
    assert.equal(fs.readFileSync(path.join(ask.package_dir, 'operator-log.txt'), 'utf8'), 'step 1 ok\nstep 2 ok');
    assert.deepEqual(verifyEvidence(path.join(project.dataDir, 'evidence', 'QA-1')), []);
    assert.equal((await verifyChain(pool)).ok, true);
    assert.equal((await claimQa())?.item.id, 'QA-2', 'the environment takes the next QA');
  });

  test('a busy environment leaves the second request waiting, without deploying (DEP-004)', async () => {
    await submit(pool, qaEnvelope('QA-1'), new Date());
    await submit(pool, qaEnvelope('QA-2'), new Date());
    await workerTurn();
    await workerTurn();
    const first = await requestOf('QA-1', 'candidate');
    const second = await requestOf('QA-2', 'candidate');
    assert.ok((await claim(first.id)).claimed);
    const refused = await claim(second.id, 'another-operator');
    assert.equal(refused.claimed, false);
    assert.match(refused.claimed ? '' : refused.reason, /held by human operator .*QA-1/);
    assert.equal((await item(second.id)).status, 'queued');
  });

  test('only the person who claimed it can report it', async () => {
    await submit(pool, qaEnvelope('QA-1'), new Date());
    await workerTurn();
    const request = await requestOf('QA-1', 'candidate');
    await assert.rejects(report(request.id, { commit }), /is queued: only a claimed request/);
    await claim(request.id);
    await assert.rejects(reportDeployment(pool, request.id, { operator: 'someone-else', outcome: 'deployed', commit }, new Date(), operatorActor), /claimed by operator; only they can report it/);
  });

  test('a version that is not the requested commit blocks QA before any test runs (DEP-007)', async () => {
    await submit(pool, qaEnvelope('QA-1'), new Date());
    await workerTurn();
    const request = await requestOf('QA-1', 'candidate');
    await claim(request.id);
    app.commit = 'f00d'.repeat(10);
    const done = await report(request.id, { commit });
    assert.equal(done.verification.level, 'UNVERIFIED');
    assert.equal((await item(request.id)).verdict, 'BLOCKED');

    const suite = new FakeSuite();
    await workerTurn(suite);
    assert.equal((await item('QA-1')).verdict, 'BLOCKED');
    assert.equal(suite.runs, 0);
    assert.match(String((await children('QA-1')).find((child) => child.type === 'approval')?.envelope.note), /QA BLOCKED: .*UNVERIFIED.* waits for its restore/);
    await requestOf('QA-1', 'restore');
  });

  test('an environment that does not answer is an infrastructure failure, not a product one (DEP-008)', async () => {
    await submit(pool, qaEnvelope('QA-1'), new Date());
    await workerTurn();
    const request = await requestOf('QA-1', 'candidate');
    await claim(request.id);
    app.ready = false;
    const done = await report(request.id, { commit });
    assert.equal(done.verification.ready, false);
    assert.equal((await item(request.id)).verdict, 'INFRA_FAILURE');
    await workerTurn();
    assert.equal((await item('QA-1')).verdict, 'INFRA_FAILURE');
  });

  test('without a version endpoint the operator attests it: exploratory QA with a warning where the profile allows it, blocked where not', async () => {
    app.version = false;
    await reprofile({ minimumLevel: { R1: 'OPERATOR_ATTESTED', R3: 'OPERATOR_ATTESTED' } });
    await submit(pool, qaEnvelope('QA-1'), new Date());
    await submit(pool, qaEnvelope('QA-3', 'R3'), new Date());
    await workerTurn();
    const r1 = await requestOf('QA-1', 'candidate');
    await claim(r1.id);
    const attested = await report(r1.id, { commit });
    assert.equal(attested.verification.level, 'OPERATOR_ATTESTED');
    assert.equal(attested.ok, true);
    await workerTurn();
    assert.equal((await item('QA-1')).verdict, 'PASSED_WITH_WARNINGS');
    const restore = await requestOf('QA-1', 'restore');
    await claim(restore.id);
    await report(restore.id, { commit: BASELINE });

    await workerTurn();
    const r3 = await requestOf('QA-3', 'candidate');
    assert.equal(deploymentAskOf(r3)?.minimum, 'ARTIFACT_VERIFIED', 'an R3 change never rests on an operator\'s word');
    await claim(r3.id);
    assert.equal((await report(r3.id, { commit })).ok, false);
    const suite = new FakeSuite();
    await workerTurn(suite);
    assert.equal((await item('QA-3')).verdict, 'BLOCKED');
    assert.equal(suite.runs, 0);
  });

  test('a deployment that could not be done ends QA as an infrastructure failure; a failed restore quarantines the environment', async () => {
    await submit(pool, qaEnvelope('QA-1'), new Date());
    await workerTurn();
    const request = await requestOf('QA-1', 'candidate');
    await claim(request.id);
    await assert.rejects(report(request.id, { outcome: 'failed' }), /needs --note/);
    await report(request.id, { outcome: 'failed', note: 'the server ran out of disk' });
    await workerTurn();
    assert.equal((await item('QA-1')).verdict, 'INFRA_FAILURE');

    const restore = await requestOf('QA-1', 'restore');
    await assert.rejects(cancelDeployment(pool, restore.id, 'no time', new Date(), operatorActor), /cannot be cancelled/);
    await claim(restore.id);
    await report(restore.id, { outcome: 'failed', note: 'the baseline build is gone' });
    assert.equal((await getResource(pool, RESOURCE))?.status, 'QUARANTINED');
    assert.equal(await activeLease(pool, 'resource', RESOURCE), null);
    await submit(pool, qaEnvelope('QA-2'), new Date());
    assert.equal(await claimQa(), null, 'a quarantined environment takes no more QA');
  });

  test('a request nobody claims is cancelled, by a person or by expiry, and its QA waits for a decision', async () => {
    await submit(pool, qaEnvelope('QA-1'), new Date());
    await submit(pool, qaEnvelope('QA-2'), new Date());
    await workerTurn();
    await workerTurn();
    const first = await requestOf('QA-1', 'candidate');
    const second = await requestOf('QA-2', 'candidate');

    await assert.rejects(cancelDeployment(pool, first.id, '', new Date(), operatorActor), /needs --note/);
    const cancelled = await cancelDeployment(pool, first.id, 'no operator today', new Date(), operatorActor);
    assert.equal((await item(first.id)).status, 'cancelled');
    assert.equal((await item('QA-1')).verdict, 'BLOCKED');
    assert.equal((await item(cancelled.approvalId)).type, 'approval');

    assert.deepEqual(await expireDeploymentRequests(pool, new Date(), operatorActor), [], 'not before its time');
    const tomorrow = new Date(Date.now() + 25 * 3600_000);
    const expired = await expireDeploymentRequests(pool, tomorrow, operatorActor);
    assert.deepEqual(expired.map((e) => e.id), [second.id]);
    assert.equal((await item('QA-2')).verdict, 'BLOCKED');

    await submit(pool, qaEnvelope('QA-3'), new Date());
    await workerTurn();
    const third = await requestOf('QA-3', 'candidate');
    await claim(third.id);
    await assert.rejects(cancelDeployment(pool, third.id, 'changed my mind', new Date(), operatorActor), /only a request nobody claimed/);
  });

  test('with no baseline to restore, the environment is released after QA', async () => {
    await upsertResource(pool, { id: RESOURCE, projectId: 'demo', url, baselineSha: null }, new Date());
    await submit(pool, qaEnvelope('QA-1'), new Date());
    await workerTurn();
    const request = await requestOf('QA-1', 'candidate');
    await claim(request.id);
    app.commit = commit;
    await report(request.id, { commit });
    await workerTurn();
    assert.equal((await item('QA-1')).verdict, 'PASSED');
    assert.equal((await children('QA-1')).some((child) => child.type === 'deploy_request' && deploymentAskOf(child)?.purpose === 'restore'), false);
    assert.equal((await getResource(pool, RESOURCE))?.status, 'AVAILABLE');
    assert.equal(await activeLease(pool, 'resource', RESOURCE), null);
  });

  test('test data nobody showed to be removed quarantines the environment instead of asking for its restore (WP-ADR-055)', async () => {
    // The data commands run from the pinned suite: any repository will do for one that only exits.
    await reprofile({ suite: { kind: 'node-test', repo: project.repo, ref: commit }, testData: { verify: { command: 'node', args: ['-e', 'process.exit(1)'] } } });
    await submit(pool, qaEnvelope('QA-1'), new Date());
    await workerTurn();
    const request = await requestOf('QA-1', 'candidate');
    await claim(request.id);
    app.commit = commit;
    await report(request.id, { commit });
    await workerTurn();

    assert.equal((await item('QA-1')).verdict, 'PASSED', 'the verdict on the change stands');
    assert.equal((await children('QA-1')).some((child) => child.type === 'deploy_request' && deploymentAskOf(child)?.purpose === 'restore'), false, 'no operator is asked to restore an environment that waits for a recovery');
    assert.equal((await getResource(pool, RESOURCE))?.status, 'QUARANTINED');
    assert.equal(await activeLease(pool, 'resource', RESOURCE), null);
    assert.deepEqual((await pendingNamespaces(pool, RESOURCE)).map((space) => space.status), ['dirty']);
    assert.deepEqual(verifyEvidence(path.join(project.dataDir, 'evidence', 'QA-1')), []);

    // The person restores the baseline by the runbook; the data is verified again, and is still there.
    app.commit = BASELINE;
    const refused = await recoverResource(pool, RESOURCE, { person: OPERATOR, commit: BASELINE, deploy: new NoDeploy(), dataDir: project.dataDir, now: () => new Date() });
    assert.equal(refused.ok, false);
    assert.match(refused.reasons[0]!, /the test data of qa_[0-9a-f]{10} \(QA QA-1\) is still there/);
    assert.equal((await getResource(pool, RESOURCE))?.status, 'QUARANTINED');
  });
});

describe('manual deployment rules', () => {
  test('a commit is named by its full SHA or a prefix of at least 7 hex digits', () => {
    const full = 'abcdef0123456789abcdef0123456789abcdef01';
    assert.equal(sameCommit(full, full), true);
    assert.equal(sameCommit('ABCDEF0', full), true);
    assert.equal(sameCommit('abcdef', full), false, 'too short to name a commit');
    assert.equal(sameCommit('main', full), false, 'a branch is not a commit');
    assert.equal(sameCommit(null, full), false);
  });

  test('the level: the application reporting the commit, the operator alone, or a disagreement', () => {
    const expected = 'abcdef0123456789abcdef0123456789abcdef01';
    assert.equal(manualLevel(expected, 'abcdef01', expected), 'MACHINE_VERIFIED');
    assert.equal(manualLevel(expected, 'abcdef01', null), 'OPERATOR_ATTESTED');
    assert.equal(manualLevel(expected, 'abcdef01', 'f00df00d'), 'UNVERIFIED', 'the application contradicts the request');
    assert.equal(manualLevel(expected, '1234567', expected), 'UNVERIFIED', 'the operator says they deployed something else');
  });

  test('R3 never accepts less than ARTIFACT_VERIFIED, whatever the profile says', () => {
    assert.equal(minimumLevelFor(undefined, 'R1'), 'MACHINE_VERIFIED');
    assert.equal(minimumLevelFor({ R1: 'OPERATOR_ATTESTED' }, 'R1'), 'OPERATOR_ATTESTED');
    assert.equal(minimumLevelFor({ R3: 'OPERATOR_ATTESTED' }, 'R3'), 'ARTIFACT_VERIFIED');
    assert.equal(minimumLevelFor({ R3: 'MACHINE_VERIFIED' }, 'R3'), 'MACHINE_VERIFIED');
  });

  test('passing tests on an attested version pass with a warning', () => {
    const suite = { exitCode: 0, total: 2, failed: 0, failures: [] };
    const attested = deriveQaVerdict({ deployOk: true, ready: true, level: 'OPERATOR_ATTESTED', minimumLevel: 'OPERATOR_ATTESTED', suite, healthyAfter: true });
    assert.equal(attested.verdict, 'PASSED_WITH_WARNINGS');
    assert.match(attested.reasons[0]!, /operator's word/);
    assert.equal(deriveQaVerdict({ deployOk: true, ready: true, level: 'MACHINE_VERIFIED', suite, healthyAfter: true }).verdict, 'PASSED');
  });

  test('a deployment request reaches the operator, and an overdue environment notifies once', () => {
    const notes = notificationsFor([
      { seq: 1, type: 'work_item.submitted', project_id: 'demo', work_item_id: 'WI-1', resource_id: RESOURCE, payload: { type: 'deploy_request', pool: 'ops', goal: 'Deploy abc on qa-manual and report it' } },
      { seq: 2, type: 'lease.overdue', project_id: null, work_item_id: 'WI-1', resource_id: null, payload: { kind: 'work', target: 'WI-1', holder: { kind: 'human', id: OPERATOR } } },
      { seq: 3, type: 'lease.overdue', project_id: null, work_item_id: 'QA-1', resource_id: RESOURCE, payload: { kind: 'resource', target: RESOURCE, holder: { kind: 'human', id: OPERATOR } } },
    ]);
    assert.deepEqual(notes.map((n) => [n.seq, n.kind, n.title, n.body]), [
      [1, 'inbox', 'Deployment: demo WI-1', 'Deploy abc on qa-manual and report it'],
      [3, 'failure', `Overdue: ${RESOURCE}`, `still held by ${OPERATOR} past its deadline`],
    ]);
  });
});

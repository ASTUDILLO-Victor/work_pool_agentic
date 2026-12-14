// qa items: deterministic, no model. Lease the shared environment, deploy the exact commit, verify
// it, run the pinned suite, keep the evidence, restore the baseline and decide (QA.txt sections 3,
// 7 and 13; WORK-POOL-AGENT.md section 7.3).
import path from 'node:path';
import type { Queryable } from '../db/pool.ts';
import { emit, tx, type Actor } from '../events.ts';
import { acquireLease, releaseLease, type Lease } from '../leases.ts';
import { requireProject } from '../projects.ts';
import { levelAtLeast, type DeployResult, type Environment, type SuiteResult, type Verification, type VerificationLevel } from '../qa/adapters.ts';
import { recordEvidence, writeEvidence } from '../qa/evidence.ts';
import { getResource, setResourceStatus, type ResourceStatus } from '../qa/resources.ts';
import { completeItem, markRunning, returnToQueue, submit, type WorkItem, type WorkItemEnvelope } from '../queue.ts';
import { actorOf, withHeartbeat, type HandlerContext } from './context.ts';
import { approvalItem, MAX_REWORK_CYCLES, reworkCount, reworkItem, type Subject } from './followups.ts';
import { deriveQaVerdict } from './verdicts.ts';

async function recordDeployment(db: Queryable, actor: Actor, row: { workItemId: string; resourceId: string; purpose: 'candidate' | 'restore'; adapter: string; commit: string; verification: Verification; minimum: VerificationLevel; result: DeployResult; startedAt: Date; finishedAt: Date }): Promise<void> {
  await tx(db, async (client) => {
    const ok = row.result.ok && levelAtLeast(row.verification.level, row.minimum);
    await client.query(
      `INSERT INTO qa_deployments (work_item_id, resource_id, purpose, adapter, commit_sha, verification_level, ok, started_at, finished_at, details)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)`,
      [row.workItemId, row.resourceId, row.purpose, row.adapter, row.commit, row.verification.level, ok, row.startedAt, row.finishedAt, { reportedCommit: row.verification.reportedCommit, ready: row.verification.ready, outputTail: row.result.outputTail }],
    );
    emit(client, { type: `deployment.${row.purpose}`, actor, occurredAt: row.finishedAt, workItemId: row.workItemId, resourceId: row.resourceId, payload: { commit: row.commit, level: row.verification.level, ok } });
  });
}

async function recordTestRun(db: Queryable, actor: Actor, workItemId: string, suiteName: string, suiteRef: string, result: SuiteResult, startedAt: Date, finishedAt: Date): Promise<void> {
  const blocked = result.blocked ?? [];
  const flaky = result.flaky ?? [];
  await tx(db, async (client) => {
    await client.query(
      `INSERT INTO qa_test_runs (work_item_id, suite, suite_ref, exit_code, total, passed, failed, skipped, started_at, finished_at, details)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)`,
      [workItemId, suiteName, suiteRef, result.exitCode, result.total, result.passed, result.failed, result.skipped, startedAt, finishedAt, { failures: result.failures, blocked, flaky, setupError: result.setupError ?? null }],
    );
    emit(client, { type: 'qa.suite_ran', actor, occurredAt: finishedAt, workItemId, payload: { suite: suiteName, ref: suiteRef, total: result.total, passed: result.passed, failed: result.failed, skipped: result.skipped, blocked: blocked.length, flaky: flaky.length } });
  });
}

const NOT_DEPLOYED: Verification = { ready: false, level: 'UNVERIFIED', reportedCommit: null, version: null };

export async function handleQa(ctx: HandlerContext, item: WorkItem, lease: Lease): Promise<void> {
  const adapters = ctx.qa;
  if (!adapters) throw new Error('This worker has no QA adapters.');
  const actor = actorOf(ctx);
  const project = await requireProject(ctx.db, item.projectId);
  const qa = project.profile.qa;
  if (!qa) throw new Error(`Project ${item.projectId} has no QA profile.`);
  const suiteAdapter = adapters.suites[qa.suite.kind];
  if (!suiteAdapter) throw new Error(`This worker cannot run ${qa.suite.kind} suites.`);
  const subject = item.envelope.subject as Subject;
  const resource = await getResource(ctx.db, qa.environment.resourceId);
  if (!resource) throw new Error(`Resource ${qa.environment.resourceId} is not registered.`);
  const environment: Environment = { ...qa.environment, url: resource.url };
  // A service without a version endpoint can only reach ARTIFACT_VERIFIED; the profile says, per risk, what is enough.
  const minimum: VerificationLevel = qa.minimumLevel?.[item.risk] ?? 'MACHINE_VERIFIED';

  await markRunning(ctx.db, item.id, lease.fencingToken, ctx.now(), actor);
  const resourceLease = await acquireLease(ctx.db, { kind: 'resource', targetId: resource.id, ownerItemId: item.id, holder: { kind: 'worker', id: ctx.workerId }, term: { ttlSeconds: ctx.ttlSeconds }, now: ctx.now(), actor });
  if (!resourceLease) {
    // Another worker took the environment between the claim and now: try again later, attempt not counted.
    await returnToQueue(ctx.db, item.id, lease.fencingToken, `environment ${resource.id} is busy`, ctx.now(), actor);
    return;
  }

  const workDir = path.join(ctx.dataDir, 'qa', item.id);
  const status = (next: ResourceStatus, changes: { deployedSha?: string | null; note?: string } = {}) =>
    setResourceStatus(ctx.db, resource.id, next, ctx.now(), actor, { ...changes, workItemId: item.id });

  let deploy: DeployResult = { ok: false, durationMs: 0, outputTail: '' };
  let verification = NOT_DEPLOYED;
  let suite: SuiteResult | null = null;
  let healthyAfter: boolean | null = null;
  let logs = '';
  let restored = false;
  const leases = [lease, resourceLease];

  try {
    await withHeartbeat(ctx, leases, async () => {
      await status('RESERVED');
      await status('DEPLOYING');
      const deployStarted = ctx.now();
      deploy = await adapters.deploy.deploy(environment, project.profile.repo, subject.commit, path.join(workDir, 'deploy'));
      await status('VERIFYING', { deployedSha: deploy.ok ? subject.commit : null });
      verification = deploy.ok ? await adapters.deploy.verify(environment, subject.commit) : NOT_DEPLOYED;
      await recordDeployment(ctx.db, actor, { workItemId: item.id, resourceId: resource.id, purpose: 'candidate', adapter: adapters.deploy.name, commit: subject.commit, verification, minimum, result: deploy, startedAt: deployStarted, finishedAt: ctx.now() });

      if (deploy.ok && verification.ready && levelAtLeast(verification.level, minimum)) {
        await status('READY');
        await status('TESTING');
        const suiteStarted = ctx.now();
        suite = await suiteAdapter.run(qa.suite, environment.url, path.join(workDir, 'suite'));
        await recordTestRun(ctx.db, actor, item.id, suiteAdapter.name, qa.suite.ref, suite, suiteStarted, ctx.now());
        healthyAfter = await adapters.deploy.healthy(environment);
      }
      await status('COLLECTING');
      logs = await adapters.deploy.logs(environment);
    });
  } catch (error) {
    // We cannot prove the environment is clean: quarantine it and let a person look (section 13.1).
    await status('QUARANTINED', { note: `QA ${item.id} aborted: ${(error as Error).message}` });
    await releaseLease(ctx.db, resourceLease.leaseId, resourceLease.fencingToken, ctx.now(), 'quarantined after an aborted QA run', actor);
    throw error;
  }

  const judgement = deriveQaVerdict({ deployOk: deploy.ok, ready: verification.ready, level: verification.level, minimumLevel: minimum, suite, healthyAfter });
  const finalSuite = suite as SuiteResult | null;
  const evidence = writeEvidence(path.join(ctx.dataDir, 'evidence', item.id), item.id, [
    { name: 'deployment.json', kind: 'deployment', content: JSON.stringify({ commit: subject.commit, adapter: adapters.deploy.name, ...deploy }, null, 2) },
    { name: 'version.json', kind: 'version', content: JSON.stringify(verification, null, 2) },
    ...(finalSuite?.reports ?? []),
    { name: 'suite-output.txt', kind: 'suite-output', content: finalSuite?.output ?? '' },
    { name: 'container-logs.txt', kind: 'logs', content: logs },
    { name: 'verdict.json', kind: 'verdict', content: JSON.stringify({ ...judgement, suiteRef: qa.suite.ref, healthyAfter }, null, 2) },
  ]);
  await recordEvidence(ctx.db, item.id, evidence, ctx.now(), actor);

  // Restore the baseline before releasing the environment, whatever the verdict (section 11).
  try {
    await withHeartbeat(ctx, leases, async () => {
      await status('RESTORING');
      if (!resource.baselineSha) {
        restored = true;
        return;
      }
      const restoreStarted = ctx.now();
      const result = await adapters.deploy.deploy(environment, project.profile.repo, resource.baselineSha, path.join(workDir, 'restore'));
      const check = result.ok ? await adapters.deploy.verify(environment, resource.baselineSha) : NOT_DEPLOYED;
      await recordDeployment(ctx.db, actor, { workItemId: item.id, resourceId: resource.id, purpose: 'restore', adapter: adapters.deploy.name, commit: resource.baselineSha, verification: check, minimum, result, startedAt: restoreStarted, finishedAt: ctx.now() });
      restored = result.ok && levelAtLeast(check.level, minimum);
    });
  } catch (error) {
    restored = false;
    ctx.log(`${item.id}: restore failed: ${(error as Error).message}`);
  }

  if (restored) {
    await status('RELEASING');
    await status('AVAILABLE', { deployedSha: resource.baselineSha });
    await releaseLease(ctx.db, resourceLease.leaseId, resourceLease.fencingToken, ctx.now(), 'released after a verified restore', actor);
  } else {
    await status('QUARANTINED', { note: `the baseline could not be restored after QA ${item.id}` });
    await releaseLease(ctx.db, resourceLease.leaseId, resourceLease.fencingToken, ctx.now(), 'quarantined: restore not verified', actor);
  }

  const now = ctx.now();
  const counts = finalSuite ? `${finalSuite.passed}/${finalSuite.total} tests passed` : 'the suite did not run';
  let followUp: WorkItemEnvelope;
  if (judgement.verdict === 'PASSED') {
    followUp = approvalItem(item, subject, `QA passed on ${subject.commit.slice(0, 12)}: ${counts}. Evidence manifest ${evidence.manifestSha256.slice(0, 12)}.`, now);
  } else if (judgement.verdict === 'FAILED' && (await reworkCount(ctx.db, item.id)) < MAX_REWORK_CYCLES) {
    const findings = [...judgement.reasons, 'The QA suite is the product contract and lives in another repository: change the code, not the expectations.'];
    followUp = reworkItem(item, findings, { baseRef: subject.commit, baseSha: subject.base }, now, judgement.reasons);
  } else {
    followUp = approvalItem(item, subject, `QA ${judgement.verdict}: ${judgement.reasons.join(' | ')}${restored ? '' : ' The environment is QUARANTINED.'}`, now);
  }

  await tx(ctx.db, async (client) => {
    await completeItem(client, item.id, lease.fencingToken, {
      status: judgement.status,
      verdict: judgement.verdict,
      details: { reasons: judgement.reasons, commit: subject.commit, level: verification.level, tests: counts, evidence: evidence.manifestPath, restored, next: `${followUp.type}:${followUp.id}` },
    }, ctx.now(), actor);
    await submit(client, followUp, ctx.now(), actor);
  });
  ctx.log(`${item.id}: QA ${judgement.verdict} (${counts}; ${verification.level}; environment ${restored ? 'restored' : 'QUARANTINED'}) -> ${followUp.type} ${followUp.id}`);
}

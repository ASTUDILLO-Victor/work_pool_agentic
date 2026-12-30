// qa items: deterministic, no model. Lease the shared environment, deploy the exact commit, verify
// it, run the pinned suite, keep the evidence, restore the baseline and decide (QA.txt sections 3,
// 7 and 13; WORK-POOL-AGENT.md section 7.3).
//
// When a person deploys the environment (WP-ADR-033) the item runs in two turns. First it asks an
// operator for the deployment and waits, holding nothing. Once the operator reports it, the item is
// back in the queue with the environment held for it: the worker takes it over, checks the version
// again, runs the suite, decides, and hands the environment to the operator's restore.
import fs from 'node:fs';
import path from 'node:path';
import { ciEvidence, publishVerdict, type EvidenceFile } from '../codehost.ts';
import type { Queryable } from '../db/pool.ts';
import { emit, tx, type Actor } from '../events.ts';
import { acquireLease, activeLease, addSeconds, releaseLease, transferLease, type Lease } from '../leases.ts';
import { requireProject, type Project, type QaProfile } from '../projects.ts';
import { DEFAULT_EVIDENCE, levelAtLeast, minimumLevelFor, type DeployResult, type Environment, type SuiteAdapter, type SuiteResult, type Verification, type VerificationLevel } from '../qa/adapters.ts';
import { collectArtifacts, discardArtifactsDir, limitsFor, NO_ARTIFACTS, prepareArtifactsDir, type CollectedArtifacts } from '../qa/artifacts.ts';
import { candidateDeploymentOf, candidateRequestOf, DEFAULT_REQUEST_HOURS, holdForRestore, prepareDeployment, probeDeployment } from '../qa/deploy-manual.ts';
import { recordEvidence, writeEvidence } from '../qa/evidence.ts';
import { expectedFailures, NO_KNOWN_FAILURES, withoutExcused, type KnownFailures } from '../qa/known-failures.ts';
import { isReady } from '../qa/probe.ts';
import { getResource, setResourceStatus, type Resource, type ResourceStatus } from '../qa/resources.ts';
import { openTestData, type TestDataSession } from '../qa/test-data.ts';
import { completeItem, markRunning, returnToQueue, submit, suspendItem, type WorkItem, type WorkItemEnvelope } from '../queue.ts';
import { actorOf, withHeartbeat, type HandlerContext } from './context.ts';
import { approvalItem, deliveryOf, MAX_REWORK_CYCLES, newItemId, reworkCount, reworkItem, suiteApprovalItem, suiteFixCount, suiteFixItem, suiteOverrideOf, type Subject, type SuiteFailure, type SuiteFix } from './followups.ts';
import { suiteTestFolders } from './suite-fix.ts';
import { classifyFailures, FAILURE_CAUSES, type LeadResult } from './lead.ts';
import { retryOrClose } from '../retries.ts';
import { proposalForQa } from '../tickets.ts';
import { deriveQaVerdict, type DevJudgement } from './verdicts.ts';
import { note, recordSeconds, timed } from '../timings.ts';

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
  // By name, so the same unstable test can be counted across runs (QA.txt 13.1, flaky_test_rate).
  const flakyTests = (result.tests ?? []).filter((test) => test.flaky).map((test) => test.name);
  await tx(db, async (client) => {
    await client.query(
      `INSERT INTO qa_test_runs (work_item_id, suite, suite_ref, exit_code, total, passed, failed, skipped, started_at, finished_at, details)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)`,
      [workItemId, suiteName, suiteRef, result.exitCode, result.total, result.passed, result.failed, result.skipped, startedAt, finishedAt, { failures: result.failures, blocked, flaky, flaky_tests: flakyTests, setupError: result.setupError ?? null }],
    );
    emit(client, { type: 'qa.suite_ran', actor, occurredAt: finishedAt, workItemId, payload: { suite: suiteName, ref: suiteRef, total: result.total, passed: result.passed, failed: result.failed, skipped: result.skipped, blocked: blocked.length, flaky: flaky.length } });
  });
}

/**
 * The failures of the run an open ticket explains (section 7.4, WP-ADR-056), asked of the tracker once
 * the tests ran. What is excused is written down, with its ticket: a failure never just disappears.
 */
async function knownOf(run: QaRun, suite: SuiteResult | null, leases: Lease[]): Promise<KnownFailures> {
  if (!suite || suite.failures.length === 0) return NO_KNOWN_FAILURES;
  const known = await withHeartbeat(run.ctx, leases, () => expectedFailures(run.ctx.db, run.project, suite, run.ctx.trackers));
  if (known.excused.length === 0 && known.notes.length === 0) return known;
  await tx(run.ctx.db, async (client) => {
    await client.query(
      'UPDATE qa_test_runs SET details = details || $2::jsonb WHERE id = (SELECT max(id) FROM qa_test_runs WHERE work_item_id = $1)',
      [run.item.id, JSON.stringify({ excused: known.excused })],
    );
    emit(client, { type: 'qa.failures_excused', actor: run.actor, occurredAt: run.ctx.now(), projectId: run.item.projectId, workItemId: run.item.id, payload: { excused: known.excused, notes: known.notes } });
  });
  run.ctx.log(`${run.item.id}: ${known.excused.length} expected failure(s)${known.notes.length > 0 ? `; ${known.notes.join('; ')}` : ''}`);
  return known;
}

const NOT_DEPLOYED: Verification = { ready: false, level: 'UNVERIFIED', reportedCommit: null, version: null };

interface QaRun {
  ctx: HandlerContext;
  actor: Actor;
  item: WorkItem;
  lease: Lease;
  project: Project;
  qa: QaProfile;
  suiteAdapter: SuiteAdapter;
  subject: Subject;
  resource: Resource;
  environment: Environment;
  minimum: VerificationLevel;
  workDir: string;
  status: (next: ResourceStatus, changes?: { deployedSha?: string | null; note?: string }) => Promise<Resource>;
}

/** Opens the data space of the run, once its environment is ready to be tested (WP-ADR-055). */
function openData(run: QaRun): Promise<TestDataSession> {
  return openTestData(
    run.ctx.db,
    {
      settings: run.qa.testData,
      suite: { repo: run.qa.suite.repo, ref: run.qa.suite.ref },
      appUrl: run.environment.url,
      workDir: path.join(run.workDir, 'data'),
      item: run.item,
      resourceId: run.resource.id,
      fencingToken: run.lease.fencingToken,
    },
    run.actor,
    run.ctx.now,
  );
}

interface Tested {
  suite: SuiteResult | null;
  healthyAfter: boolean | null;
  /** Why the project's command could not prepare the data of the run; no test ran then. */
  dataError: string | null;
  /** What the tests left for a person to look at: screenshots, traces, videos, reports (WP-ADR-057). */
  artifacts: CollectedArtifacts;
}

/** Prepares the data of the run and, with it in place, runs the suite. */
async function prepareAndTest(run: QaRun, data: TestDataSession, healthy: () => Promise<boolean>): Promise<Tested> {
  const dataError = data.settings.prepare ? await timed(run.ctx, run.item, 'test_data_preparation', () => data.prepare()) : null;
  // A command that failed does not say why: an environment that stopped answering explains it.
  if (dataError) return { suite: null, healthyAfter: await healthy(), dataError, artifacts: NO_ARTIFACTS };
  return { ...(await runSuite(run, data, healthy)), dataError: null };
}

const artifactsDirOf = (run: QaRun): string => path.join(run.workDir, 'artifacts');

/**
 * Removes the data of the run while the candidate still runs, and records what the project's
 * verification said. It never changes the verdict: data left behind is the environment's problem.
 */
async function settleData(run: QaRun, data: TestDataSession | null): Promise<void> {
  if (!data) return;
  if (data.settings.cleanup || data.settings.verify) await timed(run.ctx, run.item, 'test_data_cleanup', () => data.settle());
  else await data.settle();
  if (data.dirty) run.ctx.log(`${run.item.id}: ${dirtyNote(run.item, data)}`);
}

const dirtyNote = (item: WorkItem, data: TestDataSession): string => `the test data of QA ${item.id} (${data.namespace.id}) was not verified as removed: ${data.reason}`;

/** Runs the pinned suite against the environment, records it, and checks the environment is still healthy. */
async function runSuite(run: QaRun, data: TestDataSession, healthy: () => Promise<boolean>): Promise<{ suite: SuiteResult; healthyAfter: boolean; artifacts: CollectedArtifacts }> {
  await run.status('TESTING');
  const started = run.ctx.now();
  // Outside the checkout of the suite, which the adapter gives back when the tests end.
  const artifactsDir = prepareArtifactsDir(artifactsDirOf(run));
  const suite = await run.suiteAdapter.run(run.qa.suite, run.environment.url, path.join(run.workDir, 'suite'), { env: data.env, artifactsDir, ...(run.qa.evidence ? { evidence: run.qa.evidence } : {}) });
  const finished = run.ctx.now();
  await recordTestRun(run.ctx.db, run.actor, run.item.id, run.suiteAdapter.name, run.qa.suite.ref, suite, started, finished);
  // The adapter reports how long the tests ran; the rest of its turn was getting the suite ready.
  const execution = Math.min(suite.durationMs, finished.getTime() - started.getTime());
  const executionStarted = new Date(finished.getTime() - Math.max(0, execution));
  await note(run.ctx, run.item, 'test_checkout', started, executionStarted);
  await note(run.ctx, run.item, 'test_execution', executionStarted, finished);
  const artifacts = collectArtifacts(artifactsDir, limitsFor(run.qa.evidence?.maxMb ?? DEFAULT_EVIDENCE.maxMb));
  if (artifacts.omitted.length > 0) run.ctx.log(`${run.item.id}: ${artifacts.omitted.length} file(s) the tests left do not fit in the evidence package`);
  return { suite, healthyAfter: await healthy(), artifacts };
}

function writeQaEvidence(run: QaRun, deployment: unknown, verification: Verification, suite: SuiteResult | null, logs: { name: string; kind: string; content: string }, verdict: unknown, lead: LeadResult | null, ci: EvidenceFile[], data: TestDataSession | null, artifacts: CollectedArtifacts) {
  const evidence = writeEvidence(path.join(run.ctx.dataDir, 'evidence', run.item.id), run.item.id, [
    { name: 'deployment.json', kind: 'deployment', content: JSON.stringify(deployment, null, 2) },
    { name: 'version.json', kind: 'version', content: JSON.stringify(verification, null, 2) },
    ...(suite?.reports ?? []),
    { name: 'suite-output.txt', kind: 'suite-output', content: suite?.output ?? '' },
    // What the tests left for a person to look at: screenshots, traces, videos, their own reports (WP-ADR-057).
    ...artifacts.files.map((artifact) => ({ name: artifact.name, kind: artifact.kind, source: artifact.source })),
    // And what they left that the package did not take, so the evidence says what it lacks.
    ...(artifacts.omitted.length > 0 ? [{ name: 'suite-artifacts-omitted.json', kind: 'omitted', content: JSON.stringify(artifacts.omitted, null, 2) }] : []),
    // The data space of the run, what the project's commands did in it and how it was left (QA.txt section 12).
    ...(data ? [{ name: 'test-data.json', kind: 'test-data', content: JSON.stringify(data.report(), null, 2) }] : []),
    logs,
    ...classificationFile(lead),
    // What the CI of the code host kept for this commit, when the run tests a merge request (WP-ADR-052).
    ...ci,
    { name: 'verdict.json', kind: 'verdict', content: JSON.stringify(verdict, null, 2) },
  ]);
  // Copied and hashed: the folder the tests wrote to is not needed any more.
  discardArtifactsDir(artifactsDirOf(run));
  return evidence;
}

/** The verdict goes back to the merge request the run tested, when the profile asks for it; it never changes the run. */
function reportToCodeHost(run: QaRun, judgement: DevJudgement, counts: string, level: VerificationLevel, manifestSha256: string, suite: SuiteResult | null): Promise<void> {
  return publishVerdict(run.ctx, run.project, run.item, {
    verdict: judgement.verdict,
    commit: run.subject.commit,
    counts,
    level,
    manifestSha256,
    failures: (suite?.failures ?? []).map((failure) => failure.name),
    environment: run.resource.id,
    suiteKind: run.qa.suite.kind,
    suiteRef: run.qa.suite.ref,
  });
}

/**
 * Who acts on the verdict: the person for a pass or anything a rework cannot fix, a rework for a
 * product failure. With the Lead's classification, the contract holds only the product failures.
 */
async function followUpOf(run: QaRun, judgement: DevJudgement, counts: string, manifestSha256: string, environmentNote: string, lead: LeadResult | null, suite: SuiteResult | null, known: KnownFailures = NO_KNOWN_FAILURES): Promise<WorkItemEnvelope> {
  const { item, subject } = run;
  const now = run.ctx.now();
  const notes = [
    ...(lead?.notes ?? []),
    // In a failed run the reasons name only what counts: the developer is told what was left out, and why.
    ...(judgement.verdict === 'FAILED' ? known.excused.map((entry) => `Not part of this rework: QA test "${entry.test}" is an expected failure (open ticket ${entry.issue})`) : []),
    ...known.notes,
  ];
  const override = suiteOverrideOf(item);
  if (override) {
    // QA on a proposed suite never sets anything else in motion: the person decides on the suite first.
    if (judgement.verdict === 'PASSED' || judgement.verdict === 'PASSED_WITH_WARNINGS') {
      return suiteApprovalItem(item, override, `QA ${judgement.verdict === 'PASSED' ? 'passed' : 'passed with warnings'} on ${subject.commit.slice(0, 12)} with the suite fixed in ${override.fix_item}: ${counts}. Approve this suite change (${override.subject.branch}, ${override.ref.slice(0, 12)}) to pin it; then you decide on the change.`, now);
    }
    return approvalItem(item, subject, `QA ${judgement.verdict} even with the proposed suite ${override.ref.slice(0, 12)}, which is not pinned: ${[...judgement.reasons, ...notes].join(' | ')}${environmentNote}`, now);
  }
  if (judgement.verdict === 'PASSED') {
    return approvalItem(item, subject, `QA passed on ${subject.commit.slice(0, 12)}: ${counts}. Evidence manifest ${manifestSha256.slice(0, 12)}.`, now);
  }
  if (judgement.verdict === 'FAILED' && (await reworkCount(run.ctx.db, item.id)) < MAX_REWORK_CYCLES) {
    const findings = [...judgement.reasons, ...notes, 'The QA suite is the product contract and lives in another repository: change the code, not the expectations.'];
    return reworkItem(item, findings, { baseRef: subject.commit, baseSha: subject.base }, now, lead ? lead.contract : judgement.reasons);
  }
  const fix = await suiteFixFor(run, judgement, lead, suite);
  if (fix) return suiteFixItem(item, fix, now);
  return approvalItem(item, subject, `QA ${judgement.verdict}: ${[...judgement.reasons, ...notes].join(' | ')}${environmentNote}`, now);
}

/**
 * A QA blocked only by its suite or its data, as the Lead classified it or because tests cannot run as
 * written, gets one suite rework per chain (WP-ADR-041). Not within a delivery: the push approval it
 * leads to cannot wait on a suite change.
 */
async function suiteFixFor(run: QaRun, judgement: DevJudgement, lead: LeadResult | null, suite: SuiteResult | null): Promise<SuiteFix | null> {
  if (judgement.verdict !== 'BLOCKED' || !suite || deliveryOf(run.item)) return null;
  const blocked: SuiteFailure[] = (suite.blocked ?? []).map((test) => ({ test: test.name, cause: 'automation', reason: 'the suite cannot run it as written', message: test.message }));
  const classified: SuiteFailure[] = lead && lead.judgement.verdict === 'BLOCKED'
    ? lead.classification.failures.filter((f) => f.cause === 'data' || f.cause === 'automation').map((f) => ({ test: f.test, cause: f.cause as 'data' | 'automation', reason: f.reason, message: f.message }))
    : [];
  // Without a Lead verdict, only a run whose every problem is a test it could not run.
  if (!lead && (suite.failed > 0 || blocked.length === 0)) return null;
  const failures = [...classified, ...blocked];
  if (failures.length === 0 || !fs.existsSync(run.qa.suite.repo)) return null;
  if ((await suiteFixCount(run.ctx.db, run.item.id)) > 0) return null;
  return { qa_item: run.item.id, goal: run.item.envelope.goal, suite_repo: run.qa.suite.repo, from_ref: run.qa.suite.ref, allow: suiteTestFolders(run.qa.suite), failures };
}

/** The Lead classifies the failures of a FAILED run (WP-ADR-034); any other verdict needs no classification. */
async function classify(run: QaRun, judgement: DevJudgement, suite: SuiteResult | null, level: VerificationLevel, logs: string, leases: Lease[]): Promise<LeadResult | null> {
  if (judgement.verdict !== 'FAILED' || !suite || suite.failures.length === 0) return null;
  const lead = await classifyFailures(run.ctx, { item: run.item, lease: leases, project: run.project, subject: run.subject, level, suite, logs });
  const tally = FAILURE_CAUSES.map((cause) => `${lead.classification.failures.filter((f) => f.cause === cause).length} ${cause}`).join(', ');
  run.ctx.log(`${run.item.id}: Lead classified the failures (${tally}) -> ${lead.judgement.verdict}`);
  return lead;
}

const classificationFile = (lead: LeadResult | null) =>
  lead ? [{ name: 'classification.json', kind: 'classification', content: JSON.stringify({ leadRun: lead.runId, verdict: lead.judgement.verdict, ...lead.classification }, null, 2) }] : [];

/** verdict.json: the verdict, the one the code computed before the Lead's classification when they differ, and the failures an open ticket explains. */
const verdictRecord = (run: QaRun, judgement: DevJudgement, computed: DevJudgement, healthyAfter: boolean | null, known: KnownFailures) => ({
  ...judgement,
  ...(judgement.verdict !== computed.verdict ? { beforeClassification: computed.verdict } : {}),
  ...(known.excused.length > 0 ? { expectedFailures: known.excused } : {}),
  ...(known.notes.length > 0 ? { knownFailureNotes: known.notes } : {}),
  suiteRef: run.qa.suite.ref,
  healthyAfter,
});

const knownDetails = (known: KnownFailures) => (known.excused.length > 0 ? { expected_failures: known.excused } : {});

const classificationDetails = (lead: LeadResult | null) =>
  lead ? { lead_run: lead.runId, classification: lead.classification.failures.map((f) => ({ test: f.test, cause: f.cause, classified: f.classified })) } : {};

const countsOf = (suite: SuiteResult | null): string => (suite ? `${suite.passed}/${suite.total} tests passed` : 'the suite did not run');

const testDataDetails = (data: TestDataSession | null) => (data ? { test_data: { namespace: data.namespace.id, status: data.status } } : {});

interface TicketDrafts {
  envelopes: WorkItemEnvelope[];
  /** For the completion event of the QA item. */
  details: Record<string, unknown>;
  log: string;
}

/**
 * The product failures of the base itself become the draft of a ticket for the person (WP-ADR-031):
 * one per run. Never a reason to fail the run: if the draft cannot be prepared, the verdict and its
 * follow-up stand.
 */
async function ticketDrafts(run: QaRun, judgement: DevJudgement, lead: LeadResult | null, level: VerificationLevel, manifestSha256: string, suite: SuiteResult | null): Promise<TicketDrafts> {
  try {
    const proposal = await proposalForQa(run.ctx.db, {
      project: run.project,
      qaItem: run.item,
      verdict: judgement.verdict,
      classification: lead?.classification ?? null,
      level,
      evidenceManifestSha256: manifestSha256,
      suiteOutput: suite?.output ?? null,
      dataDir: run.ctx.dataDir,
      now: run.ctx.now(),
    });
    const details = {
      ...(proposal.envelope ? { ticket_draft: proposal.envelope.id } : {}),
      ...(proposal.known.length > 0 ? { known_issues: proposal.known } : {}),
    };
    const parts = [
      ...(proposal.envelope ? [`ticket draft ${proposal.envelope.id} for the person`] : []),
      ...(proposal.known.length > 0 ? [`${proposal.known.length} failure(s) already reported (${[...new Set(proposal.known.map((known) => known.issue))].join(', ')})`] : []),
    ];
    return { envelopes: proposal.envelope ? [proposal.envelope] : [], details, log: parts.length > 0 ? `; ${parts.join('; ')}` : '' };
  } catch (error) {
    const message = (error as Error).message;
    run.ctx.log(`${run.item.id}: the ticket drafts could not be prepared: ${message}`);
    return { envelopes: [], details: { ticket_draft_error: message }, log: '' };
  }
}

/** Times the Lead's reading of the failures. A run with nothing to classify records no analysis. */
async function analysed(run: QaRun, classifying: () => Promise<LeadResult | null>): Promise<LeadResult | null> {
  const started = run.ctx.now();
  const lead = await classifying();
  if (lead) await note(run.ctx, run.item, 'failure_analysis', started, run.ctx.now());
  return lead;
}

export async function handleQa(ctx: HandlerContext, item: WorkItem, lease: Lease): Promise<void> {
  const adapters = ctx.qa;
  if (!adapters) throw new Error('This worker has no QA adapters.');
  const actor = actorOf(ctx);
  const project = await requireProject(ctx.db, item.projectId);
  const pinned = project.profile.qa;
  if (!pinned) throw new Error(`Project ${item.projectId} has no QA profile.`);
  // A QA after a suite rework runs the proposed version of the suite instead of the pinned one (WP-ADR-041).
  const override = suiteOverrideOf(item);
  const qa = override ? { ...pinned, suite: { ...pinned.suite, ref: override.ref } } : pinned;
  const suiteAdapter = adapters.suites[qa.suite.kind];
  if (!suiteAdapter) throw new Error(`This worker cannot run ${qa.suite.kind} suites.`);
  const subject = item.envelope.subject as Subject;
  const resource = await getResource(ctx.db, qa.environment.resourceId);
  if (!resource) throw new Error(`Resource ${qa.environment.resourceId} is not registered.`);
  const run: QaRun = {
    ctx,
    actor,
    item,
    lease,
    project,
    qa,
    suiteAdapter,
    subject,
    resource,
    environment: { ...qa.environment, url: resource.url },
    // A service without a version endpoint reaches a lower level; the profile says, per risk, what is enough.
    minimum: minimumLevelFor(qa.minimumLevel, item.risk),
    workDir: path.join(ctx.dataDir, 'qa', item.id),
    status: (next, changes = {}) => setResourceStatus(ctx.db, resource.id, next, ctx.now(), actor, { ...changes, workItemId: item.id }),
  };
  if (qa.environment.manual) {
    const request = await candidateRequestOf(ctx.db, item.id);
    if (!request) return requestDeployment(run);
    if (request.status === 'queued' || request.status === 'running') throw new Error(`${item.id} was claimed while its deployment request ${request.id} is still open.`);
    return testManualDeployment(run);
  }
  return composeQa(run);
}

async function composeQa(run: QaRun): Promise<void> {
  const { ctx, actor, item, lease, resource, environment, subject, minimum } = run;
  const deployAdapter = ctx.qa!.deploy;
  await markRunning(ctx.db, item.id, lease.fencingToken, ctx.now(), actor);
  const resourceLease = await acquireLease(ctx.db, { kind: 'resource', targetId: resource.id, ownerItemId: item.id, holder: { kind: 'worker', id: ctx.workerId }, term: { ttlSeconds: ctx.ttlSeconds }, now: ctx.now(), actor });
  if (!resourceLease) {
    // Another worker took the environment between the claim and now: try again later, attempt not counted.
    await returnToQueue(ctx.db, item.id, lease.fencingToken, `environment ${resource.id} is busy`, ctx.now(), actor);
    return;
  }
  await note(ctx, item, 'lease_acquisition', lease.acquiredAt, ctx.now());

  let deploy: DeployResult = { ok: false, durationMs: 0, outputTail: '' };
  let verification = NOT_DEPLOYED;
  let suite: SuiteResult | null = null;
  let healthyAfter: boolean | null = null;
  let logs = '';
  let restored = false;
  let data: TestDataSession | null = null;
  let dataError: string | null = null;
  let artifacts: CollectedArtifacts = NO_ARTIFACTS;
  // Evidence is collected in two moments (the logs, then the files): one timing for both.
  let collectingMs = 0;
  const leases = [lease, resourceLease];

  try {
    await withHeartbeat(ctx, leases, async () => {
      await run.status('RESERVED');
      await run.status('DEPLOYING');
      const deployStarted = ctx.now();
      deploy = await timed(ctx, item, 'deployment', () => deployAdapter.deploy(environment, run.project.profile.repo, subject.commit, path.join(run.workDir, 'deploy')));
      await run.status('VERIFYING', { deployedSha: deploy.ok ? subject.commit : null });
      verification = deploy.ok ? await timed(ctx, item, 'environment_readiness', () => deployAdapter.verify(environment, subject.commit)) : NOT_DEPLOYED;
      await recordDeployment(ctx.db, actor, { workItemId: item.id, resourceId: resource.id, purpose: 'candidate', adapter: deployAdapter.name, commit: subject.commit, verification, minimum, result: deploy, startedAt: deployStarted, finishedAt: ctx.now() });

      if (deploy.ok && verification.ready && levelAtLeast(verification.level, minimum)) {
        await run.status('READY');
        data = await openData(run);
        ({ suite, healthyAfter, dataError, artifacts } = await prepareAndTest(run, data, () => deployAdapter.healthy(environment)));
      }
      await run.status('COLLECTING');
      const collecting = ctx.now();
      logs = await deployAdapter.logs(environment);
      collectingMs += ctx.now().getTime() - collecting.getTime();
      // Before the baseline comes back: the cleanup may need the application that created the data.
      await settleData(run, data);
    });
  } catch (error) {
    // We cannot prove the environment is clean: quarantine it and let a person look (section 13.1).
    await (data as TestDataSession | null)?.abandon((error as Error).message).catch(() => undefined);
    await run.status('QUARANTINED', { note: `QA ${item.id} aborted: ${(error as Error).message}` });
    await releaseLease(ctx.db, resourceLease.leaseId, resourceLease.fencingToken, ctx.now(), 'quarantined after an aborted QA run', actor);
    throw error;
  }

  const ranSuite = suite as SuiteResult | null;
  const known = await knownOf(run, ranSuite, leases);
  const computed = deriveQaVerdict({ deployOk: deploy.ok, ready: verification.ready, level: verification.level, minimumLevel: minimum, suite, healthyAfter, dataError, excused: known.excused });
  // From here on the run is read without its expected failures: the Lead, the rework and the ticket see what counts.
  const finalSuite = ranSuite ? withoutExcused(ranSuite, known.excused) : null;
  const session = data as TestDataSession | null;
  // Data nobody showed to be removed keeps the environment out of use, whatever the verdict (QA.txt section 6).
  const dirty = session?.dirty === true;

  // Restore the baseline before releasing the environment, whatever the verdict (section 11).
  try {
    await withHeartbeat(ctx, leases, async () => {
      await run.status('RESTORING');
      if (!resource.baselineSha) {
        restored = true;
        return;
      }
      const restoreStarted = ctx.now();
      const baseline = resource.baselineSha;
      const { result, check } = await timed(ctx, item, 'restore', async () => {
        const result = await deployAdapter.deploy(environment, run.project.profile.repo, baseline, path.join(run.workDir, 'restore'));
        return { result, check: result.ok ? await deployAdapter.verify(environment, baseline) : NOT_DEPLOYED };
      });
      await recordDeployment(ctx.db, actor, { workItemId: item.id, resourceId: resource.id, purpose: 'restore', adapter: deployAdapter.name, commit: baseline, verification: check, minimum, result, startedAt: restoreStarted, finishedAt: ctx.now() });
      restored = result.ok && levelAtLeast(check.level, minimum);
    });
  } catch (error) {
    restored = false;
    ctx.log(`${item.id}: restore failed: ${(error as Error).message}`);
  }

  const quarantined = !restored || dirty;
  if (!quarantined) {
    await run.status('RELEASING');
    await run.status('AVAILABLE', { deployedSha: resource.baselineSha });
    await releaseLease(ctx.db, resourceLease.leaseId, resourceLease.fencingToken, ctx.now(), 'released after a verified restore', actor);
  } else {
    const why = [...(restored ? [] : [`the baseline could not be restored after QA ${item.id}`]), ...(dirty ? [dirtyNote(item, session!)] : [])];
    await run.status('QUARANTINED', { note: why.join('; '), ...(restored ? { deployedSha: resource.baselineSha } : {}) });
    await releaseLease(ctx.db, resourceLease.leaseId, resourceLease.fencingToken, ctx.now(), restored ? 'quarantined: test data not verified as removed' : 'quarantined: restore not verified', actor);
  }

  // The environment is already free when the Lead reads the failures: classifying takes minutes, not the environment.
  const lead = await analysed(run, () => classify(run, computed, finalSuite, verification.level, logs, [lease]));
  const classified = lead?.judgement ?? computed;
  const writing = ctx.now();
  const ci = await ciEvidence(ctx, run.project, item, subject.commit);
  const evidence = writeQaEvidence(run, { commit: subject.commit, adapter: deployAdapter.name, ...deploy }, verification, ranSuite, { name: 'container-logs.txt', kind: 'logs', content: logs }, verdictRecord(run, classified, computed, healthyAfter, known), lead, ci, session, artifacts);
  await recordEvidence(ctx.db, item.id, evidence, ctx.now(), actor);
  await recordSeconds(ctx.db, item, 'evidence_collection', (collectingMs + ctx.now().getTime() - writing.getTime()) / 1000, ctx.now()).catch(() => undefined);

  // The environment is back (or quarantined, and a retry waits until a person recovers it): an
  // infrastructure failure runs again later instead of landing in the inbox (WP-ADR-037).
  const decision = await retryOrClose(ctx, item, lease, classified);
  if (decision.scheduled) return;
  const judgement = decision.judgement;

  const counts = countsOf(finalSuite);
  const environmentNote = !restored ? ' The environment is QUARANTINED.' : dirty ? ' The environment is QUARANTINED: the test data of the run was not verified as removed.' : '';
  const followUp = await followUpOf(run, judgement, counts, evidence.manifestSha256, environmentNote, lead, finalSuite, known);
  const tickets = await ticketDrafts(run, judgement, lead, verification.level, evidence.manifestSha256, finalSuite);
  await tx(ctx.db, async (client) => {
    await completeItem(client, item.id, lease.fencingToken, {
      status: judgement.status,
      verdict: judgement.verdict,
      details: { reasons: judgement.reasons, commit: subject.commit, level: verification.level, tests: counts, evidence: evidence.manifestPath, restored, next: `${followUp.type}:${followUp.id}`, ...testDataDetails(session), ...knownDetails(known), ...classificationDetails(lead), ...tickets.details },
    }, ctx.now(), actor);
    await submit(client, followUp, ctx.now(), actor);
    for (const draft of tickets.envelopes) await submit(client, draft, ctx.now(), actor);
  });
  ctx.log(`${item.id}: QA ${judgement.verdict} (${counts}; ${verification.level}; environment ${quarantined ? 'QUARANTINED' : 'restored'}) -> ${followUp.type} ${followUp.id}${tickets.log}`);
  await reportToCodeHost(run, judgement, counts, verification.level, evidence.manifestSha256, finalSuite);
}

/** Manual, first turn: ask an operator to deploy the exact commit, and wait without holding the environment. */
async function requestDeployment(run: QaRun): Promise<void> {
  const { ctx, actor, item, lease, subject, resource } = run;
  const now = ctx.now();
  const request = prepareDeployment({ qa: item, project: run.project, resource, id: newItemId(now), purpose: 'candidate', commit: subject.commit, branch: subject.branch, base: subject.base, minimum: run.minimum, dataDir: ctx.dataDir, now });
  await tx(ctx.db, async (client) => {
    await submit(client, request, now, actor);
    await suspendItem(client, item.id, lease.fencingToken, request.id, now, actor);
  });
  ctx.log(`${item.id}: waiting for an operator to deploy ${subject.commit.slice(0, 12)} on ${resource.id} (${request.id})`);
}

/** Manual, second turn: the operator reported the deployment; take the environment over, test, decide, request the restore. */
async function testManualDeployment(run: QaRun): Promise<void> {
  const { ctx, actor, item, lease, resource, environment, subject, minimum } = run;
  await markRunning(ctx.db, item.id, lease.fencingToken, ctx.now(), actor);
  const recorded = await candidateDeploymentOf(ctx.db, item.id);
  if (!recorded) throw new Error(`${item.id} has no recorded deployment to test.`);
  const held = await activeLease(ctx.db, 'resource', resource.id);
  if (!held || held.status !== 'active' || held.ownerItemId !== item.id) throw new Error(`${resource.id} is not held for ${item.id}${held ? ` (held for ${held.ownerItemId ?? 'nothing'} by ${held.holder.id})` : ''}.`);
  // A newer token: whatever the operator still sends with the old one is refused from here on.
  const resourceLease = await transferLease(ctx.db, held.leaseId, held.fencingToken, { holder: { kind: 'worker', id: ctx.workerId }, term: { ttlSeconds: ctx.ttlSeconds } }, ctx.now(), actor);
  const deployOk = recorded.details.outcome === 'deployed';
  const declared = String(recorded.details.declared ?? '');

  let verification = NOT_DEPLOYED;
  let suite: SuiteResult | null = null;
  let healthyAfter: boolean | null = null;
  let data: TestDataSession | null = null;
  let dataError: string | null = null;
  let artifacts: CollectedArtifacts = NO_ARTIFACTS;
  try {
    await withHeartbeat(ctx, [lease, resourceLease], async () => {
      // Again, now: the version the operator reported is not necessarily the one running when the suite starts.
      if (deployOk) verification = await timed(ctx, item, 'environment_readiness', () => probeDeployment(environment, subject.commit, declared));
      if (deployOk && verification.ready && levelAtLeast(verification.level, minimum)) {
        data = await openData(run);
        ({ suite, healthyAfter, dataError, artifacts } = await prepareAndTest(run, data, () => isReady(environment)));
      }
      await run.status('COLLECTING');
      await settleData(run, data);
    });
  } catch (error) {
    await (data as TestDataSession | null)?.abandon((error as Error).message).catch(() => undefined);
    await run.status('QUARANTINED', { note: `QA ${item.id} aborted: ${(error as Error).message}` });
    await releaseLease(ctx.db, resourceLease.leaseId, resourceLease.fencingToken, ctx.now(), 'quarantined after an aborted QA run', actor);
    throw error;
  }

  const ranSuite = suite as SuiteResult | null;
  const known = await knownOf(run, ranSuite, [lease, resourceLease]);
  const computed = deriveQaVerdict({ deployOk, ready: verification.ready, level: verification.level, minimumLevel: minimum, suite, healthyAfter, dataError, excused: known.excused });
  const finalSuite = ranSuite ? withoutExcused(ranSuite, known.excused) : null;
  const session = data as TestDataSession | null;
  const dirty = session?.dirty === true;
  const operatorLog = typeof recorded.details.log_file === 'string' ? readText(recorded.details.log_file) : 'The operator attached no deployment log.';
  // The environment stays held while the Lead reads: it waits for a person's restore anyway.
  const lead = await analysed(run, () => classify(run, computed, finalSuite, verification.level, operatorLog, [lease, resourceLease]));
  const judgement = lead?.judgement ?? computed;
  const writing = ctx.now();
  const ci = await ciEvidence(ctx, run.project, item, subject.commit);
  const evidence = writeQaEvidence(
    run,
    { commit: subject.commit, adapter: 'manual', ...recorded.details },
    verification,
    ranSuite,
    { name: 'operator-log.txt', kind: 'logs', content: operatorLog },
    verdictRecord(run, judgement, computed, healthyAfter, known),
    lead,
    ci,
    session,
    artifacts,
  );
  await recordEvidence(ctx.db, item.id, evidence, ctx.now(), actor);
  await note(ctx, item, 'evidence_collection', writing, ctx.now());

  const now = ctx.now();
  // With data nobody showed to be removed, no restore is asked for: the environment waits for a person's recovery.
  const restore = resource.baselineSha && !dirty
    ? prepareDeployment({ qa: item, project: run.project, resource, id: newItemId(now), purpose: 'restore', commit: resource.baselineSha, branch: run.project.profile.defaultBranch, base: null, minimum, dataDir: ctx.dataDir, now })
    : null;
  const counts = countsOf(finalSuite);
  const environmentNote = dirty ? ' The environment is QUARANTINED: the test data of the run was not verified as removed.' : restore ? ` The environment waits for its restore (${restore.id}).` : '';
  // The verdict does not wait for the restore: a rework needs no environment, only the person's restore does.
  const followUp = await followUpOf(run, judgement, counts, evidence.manifestSha256, environmentNote, lead, finalSuite, known);
  const tickets = await ticketDrafts(run, judgement, lead, verification.level, evidence.manifestSha256, finalSuite);
  await tx(ctx.db, async (client) => {
    if (dirty) {
      const baseline = resource.baselineSha ? `; the baseline ${resource.baselineSha.slice(0, 12)} was not restored either` : '';
      await setResourceStatus(client, resource.id, 'QUARANTINED', now, actor, { note: `${dirtyNote(item, session!)}${baseline}`, workItemId: item.id });
      await releaseLease(client, resourceLease.leaseId, resourceLease.fencingToken, now, 'quarantined: test data not verified as removed', actor);
    } else if (restore) {
      await setResourceStatus(client, resource.id, 'RESTORING', now, actor, { workItemId: item.id });
      const until = addSeconds(now, (run.qa.environment.manual?.requestHours ?? DEFAULT_REQUEST_HOURS) * 3600);
      await holdForRestore(client, resourceLease, restore.id, until, now, actor);
      await submit(client, restore, now, actor);
    } else {
      await setResourceStatus(client, resource.id, 'RELEASING', now, actor, { workItemId: item.id });
      await setResourceStatus(client, resource.id, 'AVAILABLE', now, actor, { workItemId: item.id });
      await releaseLease(client, resourceLease.leaseId, resourceLease.fencingToken, now, 'released: no baseline to restore', actor);
    }
    await completeItem(client, item.id, lease.fencingToken, {
      status: judgement.status,
      verdict: judgement.verdict,
      details: { reasons: judgement.reasons, commit: subject.commit, level: verification.level, tests: counts, evidence: evidence.manifestPath, restored: dirty ? false : restore ? `requested ${restore.id}` : true, next: `${followUp.type}:${followUp.id}`, ...testDataDetails(session), ...knownDetails(known), ...classificationDetails(lead), ...tickets.details },
    }, now, actor);
    await submit(client, followUp, now, actor);
    for (const draft of tickets.envelopes) await submit(client, draft, now, actor);
  });
  ctx.log(`${item.id}: QA ${judgement.verdict} (${counts}; ${verification.level}; ${dirty ? 'environment QUARANTINED' : restore ? `restore requested: ${restore.id}` : 'environment released'}) -> ${followUp.type} ${followUp.id}${tickets.log}`);
  await reportToCodeHost(run, judgement, counts, verification.level, evidence.manifestSha256, finalSuite);
}

function readText(file: string): string {
  try {
    return fs.readFileSync(file, 'utf8');
  } catch {
    return `The operator log ${file} could not be read.`;
  }
}

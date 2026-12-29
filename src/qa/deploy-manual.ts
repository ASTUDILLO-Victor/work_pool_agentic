// Manual deployment adapter (QA.txt v1.1 section 2, mode human_out_of_band; WP-ADR-033). A person
// deploys with the team's own procedure; the harness prepares the request, holds the environment for
// it, checks what was deployed and records who did it. It never deploys anything itself, so there is
// no deploy() here: prepare, request, claim, report (submitEvidence + verify + complete), cancel and
// the restore request are the operations.
//
// A request waiting for a person does not hold the environment (QA.txt section 3): the claim takes it,
// with a lease held by that person. From then on the lease stays with the QA item until the baseline
// is back: operator -> QA worker -> waiting for the restore -> operator -> released.
import fs from 'node:fs';
import path from 'node:path';
import type { Pool, Queryable } from '../db/pool.ts';
import { emit, tx, type Actor } from '../events.ts';
import { approvalItem, deploymentAskOf, deployRequestItem, type DeploymentAsk, type Subject } from '../handlers/followups.ts';
import { acquireLease, activeLease, addSeconds, LeaseStateError, releaseLease, transferLease, type Holder, type Lease } from '../leases.ts';
import { requireProject, type Project } from '../projects.ts';
import { closeWaitingItem, completeItem, getWorkItem, resumeItem, submit, type WorkItem, type WorkItemEnvelope } from '../queue.ts';
import { levelAtLeast, type Environment, type Verification, type VerificationLevel } from './adapters.ts';
import { recordTiming } from '../timings.ts';
import { reportedVersion, waitReady } from './probe.ts';
import { getResource, setResourceStatus, type Resource } from './resources.ts';

export const MANUAL_ADAPTER = 'manual';
export const DEFAULT_REQUEST_HOURS = 24;
export const DEFAULT_DEPLOY_MINUTES = 120;
const MAX_LOG_CHARS = 20_000;

/** True when `value` names `full`: the whole SHA or an unambiguous-looking prefix of at least 7 hex digits. */
export function sameCommit(value: string | null | undefined, full: string): boolean {
  const candidate = (value ?? '').trim().toLowerCase();
  return /^[0-9a-f]{7,40}$/.test(candidate) && full.toLowerCase().startsWith(candidate);
}

/**
 * How far the harness can trust a manual deployment (QA.txt v1.1 section 2.3). The operator's word
 * alone is OPERATOR_ATTESTED; the application reporting the commit is MACHINE_VERIFIED; any
 * disagreement, between the operator and the request or between the application and the request,
 * is UNVERIFIED.
 */
export function manualLevel(expected: string, declared: string, reported: string | null): VerificationLevel {
  if (!sameCommit(declared, expected)) return 'UNVERIFIED';
  if (reported === null) return 'OPERATOR_ATTESTED';
  return sameCommit(reported, expected) ? 'MACHINE_VERIFIED' : 'UNVERIFIED';
}

/** What the environment shows now, against what was requested and what the operator says they deployed. */
export async function probeDeployment(environment: Pick<Environment, 'url' | 'readyPath' | 'versionPath' | 'readyTimeoutSeconds'>, expected: string, declared: string): Promise<Verification> {
  const ready = await waitReady(environment);
  if (!ready) return { ready, level: 'UNVERIFIED', reportedCommit: null, version: null };
  const version = await reportedVersion(environment);
  return { ready, level: manualLevel(expected, declared, version.commit), reportedCommit: version.commit, version: version.body };
}

/** The holder of an environment that waits for an operator to restore it. */
export const unclaimedHolder = (requestId: string): Holder => ({ kind: 'human', id: `unclaimed:${requestId}` });

const fill = (text: string, values: Record<string, string>): string =>
  Object.entries(values).reduce((result, [name, value]) => result.split(`\${${name}}`).join(value), text);

function environmentOf(project: Project, ask: DeploymentAsk): Environment {
  const qa = project.profile.qa;
  if (!qa?.environment.manual) throw new Error(`Project ${project.id} has no manually deployed QA environment.`);
  return { ...qa.environment, url: ask.url };
}

export interface DeploymentPlan {
  qa: WorkItem;
  project: Project;
  resource: Resource;
  /** The id of the new request, which also names its package folder. */
  id: string;
  purpose: DeploymentAsk['purpose'];
  commit: string;
  branch: string | null;
  base: string | null;
  minimum: VerificationLevel;
  dataDir: string;
  now: Date;
}

/** prepare + request: writes the request package and returns the deploy_request to submit. */
export function prepareDeployment(plan: DeploymentPlan): WorkItemEnvelope {
  const environment = plan.project.profile.qa?.environment;
  const manual = environment?.manual;
  if (!environment || !manual) throw new Error(`Project ${plan.project.id} has no manually deployed QA environment.`);
  const dir = path.join(plan.dataDir, 'deployments', plan.id);
  const ask: DeploymentAsk = {
    purpose: plan.purpose,
    qa_item: plan.qa.id,
    resource_id: plan.resource.id,
    url: plan.resource.url,
    commit: plan.commit,
    branch: plan.branch,
    minimum: plan.minimum,
    package_dir: dir,
    expires_at: addSeconds(plan.now, (manual.requestHours ?? DEFAULT_REQUEST_HOURS) * 3600).toISOString(),
  };
  const values = { COMMIT: plan.commit, BRANCH: plan.branch ?? '', REPO: plan.project.profile.repo, URL: plan.resource.url };
  const steps = manual.steps.length > 0 ? manual.steps.map((step) => fill(step, values)) : ['Deploy it with the usual procedure of this environment.'];
  const verb = plan.purpose === 'candidate' ? 'Deploy' : 'Restore the baseline:';
  const claimed = plan.purpose === 'candidate'
    ? 'Claim it first: the claim reserves the environment for you, and is refused while another deployment holds it.'
    : 'The environment stays reserved for this restore; claim it to take it over.';

  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'deployment-request.json'), `${JSON.stringify({
    deployment_request_id: plan.id,
    project_id: plan.project.id,
    environment_id: plan.resource.id,
    environment_url: plan.resource.url,
    purpose: plan.purpose,
    source_control: { repo: plan.project.profile.repo, branch: plan.branch, commit_sha: plan.commit, base_sha: plan.base },
    deployment: { mode: 'human_out_of_band', requested_by: 'harness', requires_operator_confirmation: true, requested_at: plan.now.toISOString(), expires_at: ask.expires_at },
    verification: { ready: `${plan.resource.url}${environment.readyPath}`, version: `${plan.resource.url}${environment.versionPath}`, expected_commit: plan.commit, minimum_level: plan.minimum },
    qa: { work_item_id: plan.qa.id, risk_level: plan.qa.risk },
  }, null, 2)}\n`);
  fs.writeFileSync(path.join(dir, 'deployment-steps.md'), [
    `# Deployment request ${plan.id}`,
    '',
    `${verb} commit \`${plan.commit}\`${plan.branch ? ` (${plan.branch})` : ''} on \`${plan.resource.id}\` (${plan.resource.url}), for QA item ${plan.qa.id} (risk ${plan.qa.risk}).`,
    '',
    claimed,
    '',
    `    npm run harness -- deploy claim ${plan.id}`,
    '',
    '## Steps',
    '',
    ...steps.map((step, index) => `${index + 1}. ${step}`),
    '',
    '## How the harness checks it',
    '',
    `- Ready: GET ${plan.resource.url}${environment.readyPath} must answer 200.`,
    `- Version: GET ${plan.resource.url}${environment.versionPath} should report "commit": "${plan.commit}". Without it, the deployment rests on your word alone (OPERATOR_ATTESTED); this one needs ${plan.minimum}.`,
    '',
    '## When you are done',
    '',
    `    npm run harness -- deploy done ${plan.id} --commit <the commit you deployed> [--note "<what you did>"] [--log <file>]`,
    '',
    'If it could not be deployed:',
    '',
    `    npm run harness -- deploy failed ${plan.id} --note "<what happened>" [--log <file>]`,
    '',
  ].join('\n'));
  return deployRequestItem(plan.qa, plan.id, ask, manual.deployMinutes ?? DEFAULT_DEPLOY_MINUTES, plan.now);
}

/** Hands the environment, held by the QA worker, to whoever will claim the restore. */
export async function holdForRestore(db: Queryable, lease: Lease, requestId: string, until: Date, now: Date, actor: Actor): Promise<Lease> {
  return transferLease(db, lease.leaseId, lease.fencingToken, { holder: unclaimedHolder(requestId), term: { maxUntil: until } }, now, actor);
}

async function lockRequest(db: Queryable, requestId: string): Promise<{ request: WorkItem; ask: DeploymentAsk }> {
  await db.query('SELECT 1 FROM work_items WHERE id = $1 FOR UPDATE', [requestId]);
  const request = await getWorkItem(db, requestId);
  const ask = request ? deploymentAskOf(request) : null;
  if (!request || request.type !== 'deploy_request' || !ask) throw new Error(`${requestId} is not a deployment request.`);
  return { request, ask };
}

const describeHolder = (lease: Lease): string => (lease.holder.id.startsWith('unclaimed:') ? `the restore ${lease.holder.id.slice('unclaimed:'.length)}` : `${lease.holder.kind} ${lease.holder.id}`);

export type ClaimResult =
  | { claimed: true; request: WorkItem; ask: DeploymentAsk; lease: Lease; until: Date; steps: string }
  | { claimed: false; reason: string };

/**
 * claim: the operator is ready to deploy. A candidate takes the environment with a lease held by the
 * person until `deployMinutes` from now; a restore takes over the lease that kept the environment
 * for it. A busy environment leaves the request waiting, untouched (QA.txt DEP-004).
 */
export async function claimDeployment(db: Pool, requestId: string, operator: string, now: Date, actor: Actor): Promise<ClaimResult> {
  return tx(db, async (client) => {
    const { request, ask } = await lockRequest(client, requestId);
    if (request.status !== 'queued') {
      const holder = await activeLease(client, 'work', request.id);
      throw new Error(`${requestId} is ${request.status}${holder ? `, claimed by ${holder.holder.id}` : ''}.`);
    }
    const project = await requireProject(client, request.projectId);
    const until = addSeconds(now, (project.profile.qa?.environment.manual?.deployMinutes ?? DEFAULT_DEPLOY_MINUTES) * 60);
    const holder: Holder = { kind: 'human', id: operator };

    let lease: Lease | null;
    if (ask.purpose === 'candidate') {
      const busy = await activeLease(client, 'resource', ask.resource_id);
      if (busy) return { claimed: false, reason: `${ask.resource_id} is held by ${describeHolder(busy)} (owner ${busy.ownerItemId ?? 'none'}): this request keeps waiting.` };
      const resource = await getResource(client, ask.resource_id);
      if (resource?.status !== 'AVAILABLE') return { claimed: false, reason: `${ask.resource_id} is ${resource?.status ?? 'not registered'}: this request keeps waiting.` };
      lease = await acquireLease(client, { kind: 'resource', targetId: ask.resource_id, ownerItemId: ask.qa_item, holder, term: { maxUntil: until }, now, actor });
      if (!lease) return { claimed: false, reason: `${ask.resource_id} was taken a moment ago: this request keeps waiting.` };
    } else {
      const waiting = await activeLease(client, 'resource', ask.resource_id);
      if (!waiting || waiting.status !== 'active' || waiting.holder.id !== unclaimedHolder(request.id).id) {
        throw new Error(`${ask.resource_id} is not waiting for this restore${waiting ? ` (held by ${describeHolder(waiting)})` : ''}.`);
      }
      lease = await transferLease(client, waiting.leaseId, waiting.fencingToken, { holder, term: { maxUntil: until } }, now, actor);
    }

    const work = await acquireLease(client, { kind: 'work', targetId: request.id, ownerItemId: request.id, holder, term: { maxUntil: until }, now, actor });
    if (!work) throw new LeaseStateError(`Deployment request ${request.id} is queued but still has an open lease.`);
    await client.query("UPDATE work_items SET status = 'running', attempts = attempts + 1, updated_at = $2 WHERE id = $1", [request.id, now]);
    emit(client, {
      type: 'deployment.operator.claimed',
      actor,
      occurredAt: now,
      projectId: request.projectId,
      workItemId: request.id,
      resourceId: ask.resource_id,
      leaseId: lease.leaseId,
      payload: { purpose: ask.purpose, commit: ask.commit, operator, fencingToken: lease.fencingToken, until: until.toISOString() },
    });
    if (ask.purpose === 'candidate') {
      await setResourceStatus(client, ask.resource_id, 'RESERVED', now, actor, { workItemId: ask.qa_item });
      await setResourceStatus(client, ask.resource_id, 'DEPLOYING', now, actor, { workItemId: ask.qa_item });
    }
    const stepsFile = path.join(ask.package_dir, 'deployment-steps.md');
    const steps = fs.existsSync(stepsFile) ? fs.readFileSync(stepsFile, 'utf8') : `The request package is missing: ${ask.package_dir}`;
    return { claimed: true, request, ask, lease, until, steps };
  });
}

/** The operator's evidence (QA.txt v1.1 section 2.2). The identity and the time come from the harness, not from the person. */
export interface OperatorReport {
  operator: string;
  outcome: 'deployed' | 'failed';
  /** The commit the operator deployed; required when deployed. */
  commit?: string;
  note?: string;
  /** Their deployment log, if the procedure leaves one. */
  log?: string;
}

export interface ReportResult {
  request: WorkItem;
  ask: DeploymentAsk;
  verification: Verification;
  /** The deployment counts: ready, and verified at least at the level the change needs. */
  ok: boolean;
  /** What happens next, in a sentence for the operator. */
  next: string;
}

/** The claim the report rests on: the operator still holds the request and the environment for it. */
async function heldBy(db: Queryable, request: WorkItem, ask: DeploymentAsk, operator: string): Promise<{ work: Lease; environment: Lease }> {
  if (request.status !== 'running') throw new Error(`${request.id} is ${request.status}: only a claimed request can be reported.`);
  const work = await activeLease(db, 'work', request.id);
  if (!work || work.status !== 'active') throw new Error(`${request.id} has no active claim.`);
  if (work.holder.id !== operator) throw new Error(`${request.id} was claimed by ${work.holder.id}; only they can report it.`);
  const environment = await activeLease(db, 'resource', ask.resource_id);
  if (!environment || environment.status !== 'active' || environment.ownerItemId !== ask.qa_item || environment.holder.id !== operator) {
    throw new Error(`${ask.resource_id} is no longer held for this deployment${environment ? ` (held by ${describeHolder(environment)})` : ''}: the report is refused.`);
  }
  return { work, environment };
}

/**
 * submitEvidence + verify + complete. The harness checks the environment itself and records the
 * deployment with the operator's identity. A candidate sends its QA item back to the queue, where a
 * worker takes the environment over; a restore releases the environment, or quarantines it when the
 * baseline cannot be proven back.
 */
export async function reportDeployment(db: Pool, requestId: string, report: OperatorReport, now: Date, actor: Actor): Promise<ReportResult> {
  const request = await getWorkItem(db, requestId);
  const ask = request ? deploymentAskOf(request) : null;
  if (!request || !ask) throw new Error(`${requestId} is not a deployment request.`);
  if (report.outcome === 'deployed' && !report.commit?.trim()) throw new Error('deploy done needs --commit with the commit you deployed.');
  if (report.outcome === 'failed' && !report.note?.trim()) throw new Error('deploy failed needs --note with what happened.');
  // Refuse early, before waiting on the environment, when the report cannot be accepted anyway.
  const { work: claim } = await heldBy(db, request, ask, report.operator);
  const project = await requireProject(db, request.projectId);
  const environment = environmentOf(project, ask);

  const declared = report.commit?.trim() ?? '';
  const verification: Verification = report.outcome === 'deployed'
    ? await probeDeployment(environment, ask.commit, declared)
    : { ready: false, level: 'UNVERIFIED', reportedCommit: null, version: null };
  const ok = report.outcome === 'deployed' && verification.ready && levelAtLeast(verification.level, ask.minimum);
  const log = report.log ? report.log.slice(-MAX_LOG_CHARS) : null;
  const reasons = ok ? [] : [report.outcome === 'failed'
    ? `the operator could not deploy it: ${report.note!.trim()}`
    : !verification.ready
      ? `${ask.url}${environment.readyPath} never answered 200`
      : `the deployment could only be verified as ${verification.level} (operator: ${declared}; application: ${verification.reportedCommit ?? 'no commit reported'}), and it needs ${ask.minimum} of ${ask.commit.slice(0, 12)}`];
  const completion = ok
    ? { status: 'completed' as const, verdict: 'PASSED' as const }
    : report.outcome === 'deployed' && verification.ready
      ? { status: 'blocked' as const, verdict: 'BLOCKED' as const }
      : { status: 'failed' as const, verdict: 'INFRA_FAILURE' as const };
  const evidence = {
    request: request.id,
    operator: report.operator,
    reported_at: now.toISOString(),
    outcome: report.outcome,
    expected: ask.commit,
    declared: declared || null,
    reported: verification.reportedCommit,
    ready: verification.ready,
    level: verification.level,
    note: report.note?.trim() || null,
    log_file: log ? path.join(ask.package_dir, 'operator-log.txt') : null,
  };

  let next = '';
  await tx(db, async (client) => {
    const locked = await lockRequest(client, requestId);
    const { work, environment: held } = await heldBy(client, locked.request, ask, report.operator);
    if (work.fencingToken !== claim.fencingToken) throw new Error(`${requestId} was claimed again while you reported it: report it once more.`);
    await client.query(
      `INSERT INTO qa_deployments (work_item_id, resource_id, purpose, adapter, commit_sha, verification_level, ok, started_at, finished_at, details)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)`,
      [ask.qa_item, ask.resource_id, ask.purpose, MANUAL_ADAPTER, ask.commit, verification.level, ok, work.acquiredAt, now, { ...evidence, version: verification.version }],
    );
    emit(client, { type: `deployment.${ask.purpose}`, actor, occurredAt: now, workItemId: ask.qa_item, resourceId: ask.resource_id, payload: { commit: ask.commit, level: verification.level, ok, adapter: MANUAL_ADAPTER, request: request.id, operator: report.operator, outcome: report.outcome } });
    await completeItem(client, request.id, work.fencingToken, { ...completion, details: { reasons, ...evidence } }, now, actor);

    if (ask.purpose === 'candidate') {
      const deployedSha = report.outcome === 'deployed' ? (verification.reportedCommit ?? declared) : null;
      await setResourceStatus(client, ask.resource_id, 'VERIFYING', now, actor, { deployedSha, workItemId: ask.qa_item });
      if (ok) await setResourceStatus(client, ask.resource_id, 'READY', now, actor, { workItemId: ask.qa_item });
      // The environment stays with the operator until a QA worker takes it over (with a newer token).
      await resumeItem(client, ask.qa_item, request.id, now, actor);
      next = ok
        ? `QA item ${ask.qa_item} is back in the queue: a worker takes the environment over and runs the suite.`
        : `QA item ${ask.qa_item} is back in the queue and will end ${completion.verdict} without testing; then a restore is requested.`;
    } else if (ok) {
      await setResourceStatus(client, ask.resource_id, 'RELEASING', now, actor, { workItemId: ask.qa_item });
      await setResourceStatus(client, ask.resource_id, 'AVAILABLE', now, actor, { deployedSha: ask.commit, workItemId: ask.qa_item });
      await releaseLease(client, held.leaseId, held.fencingToken, now, 'released after a verified restore', actor);
      next = `${ask.resource_id} is AVAILABLE again.`;
    } else {
      await setResourceStatus(client, ask.resource_id, 'QUARANTINED', now, actor, { note: `the baseline could not be verified after QA ${ask.qa_item}: ${reasons[0]}`, workItemId: ask.qa_item });
      await releaseLease(client, held.leaseId, held.fencingToken, now, 'quarantined: restore not verified', actor);
      next = `${ask.resource_id} is QUARANTINED: it takes no more QA until a person checks it.`;
    }
  });

  fs.mkdirSync(ask.package_dir, { recursive: true });
  fs.writeFileSync(path.join(ask.package_dir, `evidence-submission${ask.purpose === 'restore' ? '-restore' : ''}.json`), `${JSON.stringify({ ...evidence, version: verification.version }, null, 2)}\n`);
  if (log) fs.writeFileSync(path.join(ask.package_dir, 'operator-log.txt'), log);
  // The person's part of the QA run: from the request to the report, counted on the QA item it serves.
  const qaItem = await getWorkItem(db, ask.qa_item);
  if (qaItem) await recordTiming(db, qaItem, ask.purpose === 'candidate' ? 'deployment' : 'restore', request.createdAt, now).catch(() => undefined);
  return { request: (await getWorkItem(db, requestId))!, ask, verification, ok, next };
}

/**
 * cancel: only a candidate request nobody claimed. Nothing was deployed, so its QA item ends BLOCKED
 * and the person decides. A restore is never cancelled: the environment would stay dirty.
 */
export async function cancelDeployment(db: Pool, requestId: string, reason: string, now: Date, actor: Actor): Promise<{ qaItem: string; approvalId: string }> {
  if (!reason.trim()) throw new Error('deploy cancel needs --note with the reason.');
  return tx(db, async (client) => {
    const { request, ask } = await lockRequest(client, requestId);
    if (ask.purpose === 'restore') throw new Error(`${requestId} restores ${ask.resource_id} and cannot be cancelled: claim it and report it done, or failed, which quarantines the environment.`);
    if (request.status !== 'queued') throw new Error(`${requestId} is ${request.status}: only a request nobody claimed can be cancelled; report a claimed one done or failed.`);
    await client.query("UPDATE work_items SET status = 'cancelled', updated_at = $2 WHERE id = $1", [request.id, now]);
    emit(client, { type: 'work_item.cancelled', actor, occurredAt: now, projectId: request.projectId, workItemId: request.id, resourceId: ask.resource_id, payload: { reason } });

    const qa = await getWorkItem(client, ask.qa_item);
    if (!qa) throw new Error(`The QA item ${ask.qa_item} of ${requestId} does not exist.`);
    const reasons = [`the deployment request ${request.id} was cancelled before anyone deployed it: ${reason}`];
    const approval = approvalItem(qa, (qa.envelope.subject ?? null) as Subject | null, `QA BLOCKED: ${reasons[0]}. Nothing was deployed or tested.`, now);
    await closeWaitingItem(client, qa.id, { status: 'blocked', verdict: 'BLOCKED', details: { reasons, commit: ask.commit, next: `approval:${approval.id}` } }, now, actor);
    await submit(client, approval, now, actor);
    return { qaItem: qa.id, approvalId: approval.id };
  });
}

/** Cancels the candidate requests nobody claimed before they expired. Run by the worker loop and by `sweep`. */
export async function expireDeploymentRequests(db: Pool, now: Date, actor: Actor): Promise<Array<{ id: string; approvalId: string }>> {
  const { rows } = await db.query<{ id: string; expires_at: string }>(
    `SELECT id, envelope->'deploys'->>'expires_at' AS expires_at FROM work_items
     WHERE type = 'deploy_request' AND status = 'queued' AND envelope->'deploys'->>'purpose' = 'candidate'
       AND (envelope->'deploys'->>'expires_at')::timestamptz <= $1
     ORDER BY created_at, id`,
    [now],
  );
  const expired: Array<{ id: string; approvalId: string }> = [];
  for (const row of rows) {
    try {
      const { approvalId } = await cancelDeployment(db, row.id, `nobody claimed it before ${row.expires_at}`, now, actor);
      expired.push({ id: row.id, approvalId });
    } catch {
      // Claimed or cancelled in the meantime: nothing to expire.
    }
  }
  return expired;
}

export interface OpenDeployment {
  item: WorkItem;
  ask: DeploymentAsk;
  claimedBy: string | null;
  until: Date | null;
  overdue: boolean;
}

/** Deployment requests waiting for an operator or claimed by one, oldest first: the operator's inbox. */
export async function openDeployments(db: Queryable): Promise<OpenDeployment[]> {
  const { rows } = await db.query<{ id: string }>("SELECT id FROM work_items WHERE type = 'deploy_request' AND status IN ('queued', 'running') ORDER BY created_at, id");
  const open: OpenDeployment[] = [];
  for (const row of rows) {
    const item = (await getWorkItem(db, row.id))!;
    const ask = deploymentAskOf(item);
    if (!ask) continue;
    const claim = item.status === 'running' ? await activeLease(db, 'work', item.id) : null;
    open.push({ item, ask, claimedBy: claim?.holder.id ?? null, until: claim?.maxUntil ?? null, overdue: claim?.overdue ?? false });
  }
  return open;
}

export interface RecordedDeployment {
  ok: boolean;
  level: VerificationLevel;
  details: Record<string, unknown>;
}

/** The last candidate deployment recorded for a QA item. */
export async function candidateDeploymentOf(db: Queryable, qaItemId: string): Promise<RecordedDeployment | null> {
  const { rows } = await db.query<{ ok: boolean; verification_level: VerificationLevel; details: Record<string, unknown> }>(
    "SELECT ok, verification_level, details FROM qa_deployments WHERE work_item_id = $1 AND purpose = 'candidate' ORDER BY id DESC LIMIT 1",
    [qaItemId],
  );
  return rows[0] ? { ok: rows[0].ok, level: rows[0].verification_level, details: rows[0].details } : null;
}

/** The latest candidate deployment request of a QA item, if it asked for one. */
export async function candidateRequestOf(db: Queryable, qaItemId: string): Promise<WorkItem | null> {
  const { rows } = await db.query<{ id: string }>(
    "SELECT id FROM work_items WHERE parent_id = $1 AND type = 'deploy_request' AND envelope->'deploys'->>'purpose' = 'candidate' ORDER BY created_at DESC, id DESC LIMIT 1",
    [qaItemId],
  );
  return rows[0] ? getWorkItem(db, rows[0].id) : null;
}

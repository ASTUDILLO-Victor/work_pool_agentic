// Recovery a person starts (QA.txt sections 4.1 and 13.1; WORK-POOL-AGENT.md section 6.3; WP-ADR-036).
// A quarantined environment goes back to AVAILABLE only when the harness proves it runs its baseline
// and answers, or when a person overrides that with a recorded note. An expired lease is never handed
// on blindly: it is recovered only when its worker is not alive, and an environment it held goes to
// quarantine, because nobody can say how the interrupted run left it.
import fs from 'node:fs';
import path from 'node:path';
import type { Pool, Queryable } from './db/pool.ts';
import { emit, tx, type Actor } from './events.ts';
import { acquireLease, activeLease, addSeconds, LeaseStateError, recoverLease, releaseLease, toLease, type Lease } from './leases.ts';
import { requireProject } from './projects.ts';
import { levelAtLeast, minimumLevelFor, type DeployAdapter, type DeployResult, type Environment, type Verification, type VerificationLevel } from './qa/adapters.ts';
import { probeDeployment } from './qa/deploy-manual.ts';
import { isReady } from './qa/probe.ts';
import { getResource, setResourceStatus, type Resource } from './qa/resources.ts';
import { settlePending, writeOffPending } from './qa/test-data.ts';
import { recoverWorkItem } from './queue.ts';
import { listWorkers, workerState } from './workers.ts';

const RECOVERY_MINUTES = 60;
const NOT_CHECKED: Verification = { ready: false, level: 'UNVERIFIED', reportedCommit: null, version: null };

export interface RecoveryOptions {
  person: string;
  /** What the person checked or did; required with force. */
  note?: string;
  /** Manually deployed environment: the commit the person restored. */
  commit?: string;
  /** Release without the harness's proof, on the person's word and note. */
  force?: boolean;
  deploy: DeployAdapter;
  dataDir: string;
  now: () => Date;
  log?: (message: string) => void;
}

export interface RecoveryResult {
  resource: Resource;
  ok: boolean;
  forced: boolean;
  verification: Verification;
  required: VerificationLevel;
  reasons: string[];
}

/**
 * Recovers a quarantined environment: restore the baseline (the harness redeploys it with Compose; a
 * person restores a manual one and gives the commit), then verify it. AVAILABLE on success; still
 * QUARANTINED, with what was found, on failure. The environment is leased to the person throughout.
 */
export async function recoverResource(db: Pool, resourceId: string, options: RecoveryOptions): Promise<RecoveryResult> {
  const actor: Actor = { kind: 'human', id: options.person };
  const note = options.note?.trim() ?? '';
  if (options.force && !note) throw new Error('--force needs --note with what you checked: the harness cannot prove it, so your note is the record.');
  const resource = await getResource(db, resourceId);
  if (!resource) throw new Error(`Resource ${resourceId} does not exist.`);
  if (resource.status !== 'QUARANTINED') throw new Error(`${resourceId} is ${resource.status}: only a quarantined environment is recovered.`);
  const project = await requireProject(db, resource.projectId);
  const qa = project.profile.qa;
  if (!qa || qa.environment.resourceId !== resourceId) throw new Error(`${resourceId} is not the QA environment of project ${project.id}.`);
  const environment: Environment = { ...qa.environment, url: resource.url };
  const manual = Boolean(environment.manual);
  if (manual && resource.baselineSha && !options.force && !options.commit?.trim()) {
    throw new Error(`${resourceId} is deployed by a person: restore ${resource.baselineSha.slice(0, 12)} with its runbook, then give --commit <the commit you restored>.`);
  }
  // The baseline at the level the project's own changes need: what QA would require of it.
  const required = minimumLevelFor(qa.minimumLevel, project.profile.dev.risk);

  const lease = await tx(db, async (client) => {
    const held = await acquireLease(client, { kind: 'resource', targetId: resourceId, holder: { kind: 'human', id: options.person }, term: { maxUntil: addSeconds(options.now(), RECOVERY_MINUTES * 60) }, now: options.now(), actor });
    if (!held) {
      const other = await activeLease(client, 'resource', resourceId);
      throw new Error(`${resourceId} has an open lease (${other?.status} lease ${other?.leaseId}, holder ${other?.holder.id}): ${other?.status === 'expired' ? 'recover it first with lease recover' : 'wait for it'}.`);
    }
    await setResourceStatus(client, resourceId, 'RESTORING', options.now(), actor, { note: `recovery by ${options.person}${note ? `: ${note}` : ''}` });
    return held;
  });

  let verification = NOT_CHECKED;
  let deploy: DeployResult = { ok: true, durationMs: 0, outputTail: '' };
  const reasons: string[] = [];
  try {
    if (!options.force) {
      if (!resource.baselineSha) {
        // Nothing to restore: answering is all there is to prove.
        verification = { ready: await isReady(environment), level: required, reportedCommit: null, version: null };
      } else if (manual) {
        verification = await probeDeployment(environment, resource.baselineSha, options.commit!.trim());
      } else {
        options.log?.(`${resourceId}: deploying the baseline ${resource.baselineSha.slice(0, 12)} again...`);
        const workDir = path.join(options.dataDir, 'recovery', `${resourceId}-${options.now().getTime()}`);
        deploy = await options.deploy.deploy(environment, project.profile.repo, resource.baselineSha, workDir);
        fs.rmSync(workDir, { recursive: true, force: true });
        verification = deploy.ok ? await options.deploy.verify(environment, resource.baselineSha) : NOT_CHECKED;
      }
      if (!deploy.ok) reasons.push(`the baseline could not be deployed: ${deploy.outputTail.split('\n').filter(Boolean).slice(-3).join(' | ') || 'no output'}`);
      else if (!verification.ready) reasons.push(`${resource.url}${environment.readyPath} did not answer 200`);
      else if (!levelAtLeast(verification.level, required)) reasons.push(`the baseline could only be verified as ${verification.level} (reported ${verification.reportedCommit ?? 'no commit'}), and it needs ${required}`);
      // With the baseline proven: the test data of the runs that left the environment like this (WP-ADR-055).
      else reasons.push(...(await settlePending(db, { settings: qa.testData, suite: qa.suite, appUrl: resource.url, workDir: path.join(options.dataDir, 'recovery', `${resourceId}-data-${options.now().getTime()}`), resourceId }, actor, options.now)));
    }
  } catch (error) {
    reasons.push(`the recovery stopped: ${(error as Error).message}`);
  }

  const ok = options.force === true || reasons.length === 0;
  const now = options.now();
  const updated = await tx(db, async (client) => {
    emit(client, {
      type: 'resource.recovery',
      actor,
      occurredAt: now,
      projectId: resource.projectId,
      resourceId,
      leaseId: lease.leaseId,
      payload: { ok, forced: options.force === true, note: note || null, baseline: resource.baselineSha, level: verification.level, required, reported: verification.reportedCommit, ready: verification.ready, reasons },
    });
    // Released on the person's word: so is the test data nobody showed to be removed.
    if (options.force) await writeOffPending(client, resourceId, options.person, note, now, actor);
    const next = ok
      ? await setResourceStatus(client, resourceId, 'AVAILABLE', now, actor, { deployedSha: resource.baselineSha, note: options.force ? `released by ${options.person} without verification: ${note}` : `recovered by ${options.person}` })
      : await setResourceStatus(client, resourceId, 'QUARANTINED', now, actor, { note: `recovery failed: ${reasons.join('; ')}` });
    await releaseLease(client, lease.leaseId, lease.fencingToken, now, ok ? 'recovered' : 'recovery failed', actor);
    return next;
  });
  return { resource: updated, ok, forced: options.force === true, verification, required, reasons };
}

/**
 * Recovers one expired lease. A work item goes back to the queue (or to dead_letter after its last
 * attempt); an environment goes to quarantine. Shared with a worker that restarts (worker.ts).
 */
export async function recoverExpiredLease(db: Queryable, lease: Lease, note: string, now: Date, actor: Actor): Promise<string> {
  if (lease.kind === 'work') {
    const item = await recoverWorkItem(db, lease.leaseId, note, now, 3, actor);
    return `recovered ${item.id}: back to ${item.status}`;
  }
  await recoverLease(db, lease.leaseId, note, now, actor);
  await setResourceStatus(db, lease.targetId, 'QUARANTINED', now, actor, { note: `${note}; check the environment, then: resource recover ${lease.targetId}` });
  return `quarantined ${lease.targetId}: its run was interrupted`;
}

async function expiredLeases(db: Queryable, filter: { leaseId?: number; holderId?: string }): Promise<Lease[]> {
  const { rows } = await db.query<Parameters<typeof toLease>[0]>(
    "SELECT * FROM leases WHERE status = 'expired' AND ($1::bigint IS NULL OR lease_id = $1) AND ($2::text IS NULL OR holder_id = $2) ORDER BY lease_id",
    [filter.leaseId ?? null, filter.holderId ?? null],
  );
  return rows.map(toLease);
}

/**
 * A person recovers the expired leases of a worker, or one lease by id, after the worker died and is
 * not coming back with the same id. Refused while that worker still reports itself alive.
 */
export async function recoverLeases(db: Pool, filter: { leaseId?: number; holderId?: string }, note: string, now: Date, actor: Actor): Promise<string[]> {
  if (!note.trim()) throw new Error('lease recover needs --note with what you checked.');
  if (filter.leaseId === undefined && !filter.holderId) throw new Error('lease recover needs a lease id or --worker <id>.');
  const leases = await expiredLeases(db, filter);
  if (leases.length === 0) {
    const { rows } = filter.leaseId !== undefined ? await db.query<{ status: string }>('SELECT status FROM leases WHERE lease_id = $1', [filter.leaseId]) : { rows: [] };
    throw new LeaseStateError(rows[0] ? `Lease ${filter.leaseId} is ${rows[0].status}: only an expired lease is recovered.` : `No expired lease${filter.holderId ? ` of ${filter.holderId}` : ` ${filter.leaseId}`}.`);
  }
  const workers = await listWorkers(db);
  const notes: string[] = [];
  for (const lease of leases) {
    const holder = workers.find((w) => w.workerId === lease.holder.id);
    if (holder && ['alive', 'stopping'].includes(workerState(holder, now))) {
      throw new LeaseStateError(`${lease.holder.id} still reports itself alive (pid ${holder.pid}): stop it, or let it recover its own leases.`);
    }
    notes.push(await recoverExpiredLease(db, lease, `recovered by ${actor.id}: ${note}`, now, actor));
  }
  return notes;
}

export interface ResourceOverview {
  resource: Resource;
  lease: Lease | null;
  /** The latest note on its status: why it is quarantined, who recovered it. */
  note: string | null;
  noteAt: Date | null;
}

export async function resourceOverview(db: Queryable, resourceId?: string): Promise<ResourceOverview[]> {
  const { rows } = await db.query<{ id: string }>('SELECT id FROM resources WHERE ($1::text IS NULL OR id = $1) ORDER BY id', [resourceId ?? null]);
  const overview: ResourceOverview[] = [];
  for (const { id } of rows) {
    const resource = (await getResource(db, id))!;
    const lease = await activeLease(db, 'resource', id);
    const last = await db.query<{ note: string; occurred_at: Date }>(
      "SELECT payload->>'note' AS note, occurred_at FROM events WHERE resource_id = $1 AND type = 'resource.status' AND payload->>'note' IS NOT NULL ORDER BY seq DESC LIMIT 1",
      [id],
    );
    overview.push({ resource, lease, note: last.rows[0]?.note ?? null, noteAt: last.rows[0]?.occurred_at ?? null });
  }
  return overview;
}

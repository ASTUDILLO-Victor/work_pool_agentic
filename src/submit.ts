// Queuing work a person asks for: a change for an agent, or QA of an existing branch. One place for
// the command line and the API (WP-ADR-047), so both admit exactly the same items.
import { mergeBase } from './approvals.ts';
import type { Pool } from './db/pool.ts';
import type { Actor } from './events.ts';
import { branchExists, diffText, headSha, sha256 } from './git.ts';
import { newChange, newItemId, qaRequirements, type Subject } from './handlers/followups.ts';
import { requireProject } from './projects.ts';
import { RISKS, submit, type Risk, type WorkItemEnvelope } from './queue.ts';
import { reopenFiles } from './scope.ts';

export class RequestError extends Error {
  override name = 'RequestError';
}

export interface DevRequest {
  projectId: string;
  goal: string;
  /** Default: the risk of the project profile. */
  risk?: string;
  /** Narrows the scope of the profile. */
  allow?: string[];
  /** Adds to the profile's denials; never replaces them, so forbidden zones stay closed. */
  deny?: string[];
  /** Test files that fail on the base branch, opened for this item (WP-ADR-022). */
  reopen?: string[];
}

export interface QueuedDev {
  id: string;
  risk: Risk;
  reopened: string[];
}

export async function queueDev(db: Pool, request: DevRequest, now: Date, actor: Actor): Promise<QueuedDev> {
  if (!request.projectId?.trim() || !request.goal?.trim()) throw new RequestError('A change needs a project and a goal.');
  const project = await requireProject(db, request.projectId);
  const dev = project.profile.dev;
  const risk = (request.risk ?? dev.risk) as Risk;
  if (!RISKS.includes(risk)) throw new RequestError('The risk must be R0, R1, R2 or R3.');
  const allow = request.allow && request.allow.length > 0 ? request.allow : dev.scopeAllow;
  const reopen = request.reopen ?? [];
  const opened = reopen.length > 0 ? reopenFiles(dev, allow, reopen) : { scope: { allow, deny: dev.scopeDeny }, checks: dev.checks, reopened: [] };
  const id = newItemId(now);
  const envelope: WorkItemEnvelope = {
    id,
    type: 'dev',
    pool: 'dev',
    project_id: project.id,
    risk,
    priority: 'P1',
    idempotency_key: `${project.id}:dev:${id}`,
    goal: request.goal.trim(),
    inputs: [{ kind: 'branch', ref: project.profile.defaultBranch, sha: headSha(project.profile.repo, project.profile.defaultBranch) }],
    scope: { allow: opened.scope.allow, deny: [...opened.scope.deny, ...(request.deny ?? [])] },
    requires: ['provider:anthropic', 'git'],
    deliverable: { kind: 'patch' },
    budget: { minutes_max: dev.timeoutMinutes, on_exceed: 'abort', usd_max: dev.budgetUsd },
    checks: opened.checks,
    ...(opened.reopened.length > 0 ? { reopened: opened.reopened } : {}),
  };
  await submit(db, envelope, now, actor);
  return { id, risk, reopened: opened.reopened };
}

export interface QaRequest {
  projectId: string;
  branch: string;
  /** What the change is meant to do: without it, a rework can only guess. */
  goal: string;
}

export interface QueuedQa {
  id: string;
  /** False when that commit was already queued with the pinned suite. */
  created: boolean;
  commit: string;
  /** What was still pending of the same branch at an older commit (WP-ADR-038). */
  superseded: string[];
}

export async function queueQa(db: Pool, request: QaRequest, now: Date, actor: Actor): Promise<QueuedQa> {
  if (!request.projectId?.trim() || !request.branch?.trim() || !request.goal?.trim()) throw new RequestError('QA needs a project, a branch and the goal of the change.');
  const project = await requireProject(db, request.projectId);
  const qa = project.profile.qa;
  if (!qa) throw new RequestError(`Project ${project.id} has no QA profile.`);
  const repo = project.profile.repo;
  const branch = request.branch.trim();
  if (!branchExists(repo, branch)) throw new RequestError(`Branch ${branch} does not exist in ${repo}.`);
  const commit = headSha(repo, `refs/heads/${branch}`);
  const base = mergeBase(repo, project.profile.defaultBranch, commit);
  const subject: Subject = { repo, branch, base, commit, diff_sha256: sha256(diffText(repo, base, commit)) };
  const id = newItemId(now);
  const queued = await submit(db, {
    id,
    type: 'qa',
    pool: 'qa',
    project_id: project.id,
    risk: project.profile.dev.risk,
    priority: 'P1',
    idempotency_key: `${project.id}:qa:${commit}:${qa.suite.ref}`,
    // The same branch sent again at a newer commit supersedes what is pending of this one (WP-ADR-038).
    change: newChange(`qa:${project.id}:${branch}`, id, now),
    goal: request.goal.trim(),
    inputs: [{ kind: 'commit', ...subject }],
    scope: { allow: project.profile.dev.scopeAllow, deny: project.profile.dev.scopeDeny },
    requires: qaRequirements(project),
    deliverable: { kind: 'verdict' },
    budget: { minutes_max: 30, on_exceed: 'abort' },
    resource_id: qa.environment.resourceId,
    subject,
    checks: project.profile.dev.checks,
  }, now, actor);
  if (!queued.created) return { id: queued.id, created: false, commit, superseded: [] };
  const superseded = (await db.query<{ id: string }>("SELECT work_item_id AS id FROM events WHERE type = 'work_item.superseded' AND payload->>'by' = $1 ORDER BY seq", [id])).rows.map((row) => row.id);
  return { id, created: true, commit, superseded };
}

// Delivering an approved change to the team (WP-ADR-032). The base branch of the project mirrors the
// team's branch, so nothing is merged locally: the change is replayed onto the mirror head as
// harness/<delivery item>, checked and tested again, and a person pushes it with their own credentials
// as a draft merge request. The harness holds no write credential; it only reads the upstream source,
// the same way it reads the mirrored branch, to check what was pushed.
import { execFileSync } from 'node:child_process';
import type { Pool, Queryable } from './db/pool.ts';
import { emit, tx, type Actor } from './events.ts';
import { git, gitBytes, headSha } from './git.ts';
import { EMPTY_DIFF_SHA256 } from './handlers/dev.ts';
import { deliveryItem, deliveryOf, specTaskOf, type Delivery, type DeliveryRequest, type Subject } from './handlers/followups.ts';
import { requireProject, type Project } from './projects.ts';
import { getWorkItem, submit, type WorkItem, type WorkItemEnvelope } from './queue.ts';
import type { Upstream } from './upstream.ts';

/** Paths that never reach the team: OpenSpec stays in the harness, the team's repository does not use it. */
export const NOT_DELIVERED = ['openspec'];

const lines = (output: string): string[] => (output ? output.split(/\r?\n/).filter(Boolean) : []);
const short = (sha: string): string => sha.slice(0, 12);

/** Why an approved change is not delivered on its own, or null when it is. */
export function deliveryProblem(approval: WorkItem, project: Project): string | null {
  if (!project.profile.upstream) return 'the project has no upstream, so its changes are merged locally';
  if (approval.envelope.approves === 'spec') return 'a specification is delivered with the last item built on it';
  if (deliveryOf(approval)) return 'this approval is already the push of a delivery';
  const subject = (approval.envelope.subject ?? null) as Subject | null;
  if (!subject) return 'the approval has no change to deliver';
  const task = specTaskOf(approval);
  if (task && task.index + 1 < task.total) return `item ${task.index + 1} of ${task.total} of the spec "${task.change}" is delivered with the last item`;
  if (subject.diff_sha256 === EMPTY_DIFF_SHA256) return `${subject.branch} adds nothing to its base`;
  return null;
}

/** Where the chain of an approved change started: for an item of a specification, where the specification started. */
export async function chainBaseOf(db: Queryable, approval: WorkItem, subject: Subject): Promise<string> {
  const task = specTaskOf(approval);
  if (!task) return subject.base;
  const spec = await getWorkItem(db, task.approval_id);
  const specSubject = (spec?.envelope.subject ?? null) as Subject | null;
  if (!specSubject) throw new Error(`The approval ${task.approval_id} of the spec "${task.change}" has no commit to start from.`);
  return specSubject.base;
}

/** The delivery item of an approved change, or why there is none. */
export async function planDelivery(db: Queryable, approval: WorkItem, project: Project, now: Date): Promise<{ envelope: WorkItemEnvelope } | { problem: string }> {
  const problem = deliveryProblem(approval, project);
  if (problem) return { problem };
  const subject = approval.envelope.subject as Subject;
  const { repo, defaultBranch } = project.profile;
  try {
    git(repo, 'cat-file', '-e', `${subject.commit}^{commit}`);
  } catch {
    return { problem: `its commit ${short(subject.commit)} is no longer in ${repo}` };
  }
  const request: DeliveryRequest = {
    approval_id: approval.id,
    commit: subject.commit,
    chain_base: await chainBaseOf(db, approval, subject),
    queued_on: headSha(repo, `refs/heads/${defaultBranch}`),
  };
  return { envelope: deliveryItem(approval, request, now) };
}

/** Delivers a change approved earlier: before WP-ADR-032, or again on a newer base. */
export async function queueDelivery(db: Pool, approvalId: string, now: Date, actor: Actor): Promise<{ id: string; created: boolean; status: string; target: string; base: string }> {
  const approval = await getWorkItem(db, approvalId);
  if (!approval || approval.type !== 'approval') throw new Error(`${approvalId} is not an approval item.`);
  const { rows } = await db.query<{ decision: string }>('SELECT decision FROM approvals WHERE work_item_id = $1', [approvalId]);
  if (rows[0]?.decision !== 'approved') throw new Error(`${approvalId} is ${rows[0] ? 'rejected' : 'not decided yet'}: only an approved change is delivered.`);
  const project = await requireProject(db, approval.projectId);
  const plan = await planDelivery(db, approval, project, now);
  if ('problem' in plan) throw new Error(`${approvalId} is not delivered: ${plan.problem}.`);
  const queued = await submit(db, plan.envelope, now, actor);
  const status = (await getWorkItem(db, queued.id))?.status ?? 'queued';
  return { ...queued, status, target: project.profile.defaultBranch, base: (plan.envelope.delivers as DeliveryRequest).queued_on };
}

/**
 * The commits of the chain that the base lacks: reachable from the approved commit, not from the base
 * nor from where the chain started, which keeps out what the chain was built on (for example merges
 * into the old local branch, from before WP-ADR-032).
 */
export function chainCommits(repo: string, request: DeliveryRequest, base: string): string[] {
  const range = [request.commit, `^${base}`, `^${request.chain_base}`];
  const merges = lines(git(repo, 'rev-list', '--min-parents=2', ...range));
  if (merges.length > 0) throw new Error(`The chain of ${request.approval_id} has merge commits (${merges.map(short).join(', ')}); only a linear chain is replayed.`);
  return lines(git(repo, 'rev-list', '--reverse', '--topo-order', ...range));
}

/**
 * Approved changes the chain was built on that the base does not have yet: their head commit is behind
 * where the chain started and not in the base. Such a chain is delivered after them, once they are merged
 * into the team's branch, never reworked against their absence. Specifications are left out: they reach
 * the team with their last item.
 */
export async function pendingApprovals(db: Queryable, projectId: string, repo: string, request: DeliveryRequest, base: string): Promise<string[]> {
  const pending = new Set(lines(git(repo, 'rev-list', request.chain_base, `^${base}`)));
  if (pending.size === 0) return [];
  const { rows } = await db.query<{ id: string; commit: string | null }>(
    `SELECT w.id, w.envelope #>> '{subject,commit}' AS commit
       FROM approvals a JOIN work_items w ON w.id = a.work_item_id
      WHERE a.decision = 'approved' AND w.project_id = $1 AND w.id <> $2 AND w.envelope ->> 'approves' IS DISTINCT FROM 'spec'
      ORDER BY a.decided_at, w.id`,
    [projectId, request.approval_id],
  );
  return rows.filter((row) => row.commit !== null && pending.has(row.commit)).map((row) => row.id);
}

const deliveredPaths = ['--', '.', ...NOT_DELIVERED.map((path) => `:(exclude)${path}`)];

/** The diff of a range without the paths that never reach the team, as text for a person or an agent. */
export function deliveredDiff(repo: string, from: string, to: string): string {
  return git(repo, 'diff', '--no-color', from, to, ...deliveredPaths);
}

export type Replay =
  | { ok: true; replayed: Array<{ from: string; to: string }> }
  | { ok: false; commit: string; files: string[]; reason: string };

/**
 * Replays the commits, in order, in a worktree at the base: each one without the paths that are not
 * delivered, keeping its message and author. A commit whose changes the base already has is dropped.
 * On a conflict the worktree is left clean at the last replayed commit.
 */
export function replayChain(worktree: string, commits: string[]): Replay {
  const replayed: Array<{ from: string; to: string }> = [];
  for (const sha of commits) {
    const patch = gitBytes(worktree, ['diff', '--binary', '--full-index', '-M', `${sha}^`, sha, ...deliveredPaths]);
    if (patch.length === 0) continue;
    try {
      gitBytes(worktree, ['apply', '--3way', '--index', '--whitespace=nowarn'], patch);
    } catch (error) {
      const files = lines(git(worktree, 'diff', '--name-only', '--diff-filter=U'));
      const stderr = String((error as { stderr?: Buffer }).stderr ?? (error as Error).message);
      git(worktree, 'reset', '-q', '--hard', 'HEAD');
      const reason = lines(stderr).find((line) => /^(error|fatal):/.test(line)) ?? lines(stderr)[0] ?? 'git apply failed';
      return { ok: false, commit: sha, files, reason };
    }
    if (git(worktree, 'diff', '--cached', '--name-only') === '') continue;
    git(worktree, 'commit', '-q', '--no-verify', '-C', sha);
    replayed.push({ from: sha, to: headSha(worktree) });
  }
  return { ok: true, replayed };
}

/** A URL without user name or password: a credential never goes into a command the harness prints. */
export function withoutCredentials(url: string): string {
  if (!/^[a-z][a-z0-9+.-]*:\/\//i.test(url)) return url;
  try {
    const parsed = new URL(url);
    parsed.username = '';
    parsed.password = '';
    return parsed.toString();
  } catch {
    return url;
  }
}

const isUrl = (source: string): boolean => /^[a-z][a-z0-9+.-]*:\/\//i.test(source) || /^[\w.-]+@[\w.-]+:/.test(source);
// A local repository, with forward slashes: git accepts them on Windows, and a printed command keeps working in any shell.
const localOrUrl = (target: string): string => (isUrl(target) ? withoutCredentials(target) : target.replace(/\\/g, '/'));

/**
 * Where the person pushes. A URL source is the team's server itself; a local copy (the developer's,
 * until the read-only token exists) points at it through the remote of the mirrored ref, which is read,
 * never fetched.
 */
export function pushUrlOf(upstream: Upstream): string {
  if (isUrl(upstream.source)) return withoutCredentials(upstream.source);
  const remote = /^refs\/remotes\/([^/]+)\//.exec(upstream.ref)?.[1];
  if (!remote) return localOrUrl(upstream.source);
  let url = '';
  try {
    url = git(upstream.source, 'config', '--get', `remote.${remote}.url`);
  } catch {
    // Not configured: reported below.
  }
  if (!url) throw new Error(`${upstream.source} has no URL for its remote "${remote}", so there is nowhere to push the delivery.`);
  return localOrUrl(url);
}

/** The delivery branch as the upstream source shows it: next to the mirrored ref, under the same prefix. */
export function branchRefInSource(upstream: Upstream, target: string, branch: string): string {
  if (!upstream.ref.endsWith(`/${target}`)) throw new Error(`The upstream ref ${upstream.ref} does not end with the branch ${target}.`);
  return `${upstream.ref.slice(0, -target.length)}${branch}`;
}

/**
 * Head of a ref in another repository, or null when it does not exist. Only reads: no credential
 * helper and no prompt, so it never borrows the person's credentials nor waits for them.
 */
export function remoteHead(cwd: string, source: string, ref: string): string | null {
  const output = execFileSync('git', ['-c', 'credential.helper=', '-c', 'core.askPass=', 'ls-remote', source, ref], {
    cwd,
    encoding: 'utf8',
    windowsHide: true,
    stdio: ['ignore', 'pipe', 'pipe'],
    timeout: 60_000,
    env: { ...process.env, GIT_TERMINAL_PROMPT: '0', GCM_INTERACTIVE: 'never' },
  });
  const line = lines(output).find((entry) => entry.endsWith(`\t${ref}`));
  return line ? line.split('\t')[0]! : null;
}

/**
 * Text that goes inside double quotes on one line, and means the same in bash, PowerShell and cmd:
 * no quotes, no variable or escape characters, no line breaks.
 */
export function safeText(text: string, max: number): string {
  const clean = text.replace(/["`$%!\\\r\n\t]/g, ' ').replace(/\s+/g, ' ').trim();
  return clean.length > max ? `${clean.slice(0, max - 3).trimEnd()}...` : clean;
}

export interface PushCommand {
  /** Arguments of git, for whoever runs it without a shell. */
  args: string[];
  /** The same as one line for the person to copy. */
  line: string;
}

/**
 * The push the person runs with their own credentials: the exact approved commit to the delivery
 * branch, and GitLab push options that open a draft merge request into the team's branch.
 */
export function pushCommand(repo: string, delivery: Delivery, commit: string, note: string): PushCommand {
  const description = `Delivered by the AI Engineering Harness (WP-ADR-032): approved change ${delivery.approval_id}, replayed on ${delivery.target} at ${short(delivery.base)} as ${delivery.replayed.length} commit(s). ${note}`;
  const args = [
    // Forward slashes: git accepts them on Windows, and the line then works in bash, PowerShell and cmd alike.
    '-C', repo.replace(/\\/g, '/'),
    'push', delivery.push_url, `${commit}:refs/heads/${delivery.branch}`,
    '-o', 'merge_request.create',
    '-o', 'merge_request.draft',
    '-o', `merge_request.target=${delivery.target}`,
    '-o', `merge_request.title=${safeText(delivery.title, 200)}`,
    '-o', `merge_request.description=${safeText(description, 1000)}`,
  ];
  const quote = (arg: string): string => (/^[A-Za-z0-9_./:=+@-]+$/.test(arg) ? arg : `"${arg}"`);
  return { args, line: ['git', ...args.map(quote)].join(' ') };
}

export interface DeliveryCheck {
  /** pushed: the branch holds the approved commit; mismatch: another commit; unapproved: pushed before approval; absent: not there (yet). */
  outcome: 'pushed' | 'mismatch' | 'unapproved' | 'absent';
  branch: string;
  expected: string;
  found: string | null;
  source: string;
  ref: string;
}

/** Checks what the person pushed against what was approved, and records it unless nothing is there yet. */
export async function verifyDelivery(db: Pool, approvalId: string, now: Date, actor: Actor): Promise<DeliveryCheck> {
  const approval = await getWorkItem(db, approvalId);
  const delivery = approval ? deliveryOf(approval) : null;
  const subject = (approval?.envelope.subject ?? null) as Subject | null;
  if (!approval || approval.type !== 'approval' || !delivery || !subject) throw new Error(`${approvalId} is not the push approval of a delivery.`);
  const project = await requireProject(db, approval.projectId);
  const upstream = project.profile.upstream;
  if (!upstream) throw new Error(`Project ${approval.projectId} has no upstream to read the delivery from.`);
  const { rows } = await db.query<{ decision: string }>('SELECT decision FROM approvals WHERE work_item_id = $1', [approvalId]);
  const approved = rows[0]?.decision === 'approved';

  const ref = branchRefInSource(upstream, delivery.target, delivery.branch);
  const found = remoteHead(project.profile.repo, upstream.source, ref);
  const outcome: DeliveryCheck['outcome'] = found === null ? 'absent' : found !== subject.commit ? 'mismatch' : approved ? 'pushed' : 'unapproved';
  const check: DeliveryCheck = { outcome, branch: delivery.branch, expected: subject.commit, found, source: upstream.source, ref };
  if (outcome !== 'absent') {
    await tx(db, async (client) => {
      emit(client, { type: outcome === 'pushed' ? 'delivery.verified' : 'delivery.flagged', actor, occurredAt: now, projectId: approval.projectId, workItemId: approvalId, payload: { ...check } });
    });
  }
  return check;
}

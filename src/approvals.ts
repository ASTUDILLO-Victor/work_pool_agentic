// Approvals bound to a hash (WORK-POOL-AGENT.md section 9, M8): a decision covers exactly the
// commit and diff that were reviewed and tested. If the branch moved or the diff changed since,
// the approval is refused as stale. Merging stays a human action (A5): the harness only prints it.
import type { Pool, Queryable } from './db/pool.ts';
import { canonicalJson, emit, tx, type Actor } from './events.ts';
import { branchExists, diffText, git, headSha, sha256 } from './git.ts';
import { specRevisionItem, specTaskItem, specTaskOf, type Subject } from './handlers/followups.ts';
import { requireProject } from './projects.ts';
import { closeHumanItem, getWorkItem, submit, type WorkItem, type WorkItemEnvelope } from './queue.ts';
import type { SpecPlan } from './spec/plan.ts';

export const APPROVAL_POLICY_VERSION = 'approval-v1';

export class StaleApprovalError extends Error {
  override name = 'StaleApprovalError';
}

export async function inbox(db: Queryable): Promise<WorkItem[]> {
  const { rows } = await db.query<{ id: string }>("SELECT id FROM work_items WHERE pool = 'human' AND status = 'queued' ORDER BY created_at, id");
  const items: WorkItem[] = [];
  for (const row of rows) items.push((await getWorkItem(db, row.id))!);
  return items;
}

/** Recomputes the subject from the repository; returns the reason it no longer matches, if any. */
export function staleReason(subject: Subject): string | null {
  if (!branchExists(subject.repo, subject.branch)) return `the branch ${subject.branch} no longer exists`;
  const head = headSha(subject.repo, `refs/heads/${subject.branch}`);
  if (head !== subject.commit) return `the branch ${subject.branch} moved from ${subject.commit.slice(0, 12)} to ${head.slice(0, 12)} after the change was reviewed and tested`;
  const diffHash = sha256(diffText(subject.repo, subject.base, subject.commit));
  if (diffHash !== subject.diff_sha256) return 'the diff no longer matches the one that was reviewed and tested';
  return null;
}

/**
 * Who decides an approval. A person may delegate a decision to an agent explicitly (WP-ADR-024): the
 * ledger then names the agent as the actor and the person who delegated, never the person alone.
 */
export function decider(delegate: string | undefined, note: string | undefined, username: string): Actor {
  if (delegate === undefined) return { kind: 'human', id: username };
  if (!delegate.trim()) throw new Error('--delegated-to needs the name of the agent that decides.');
  if (!note?.trim()) throw new Error('A delegated decision needs --note with its reason.');
  return { kind: 'agent', id: `${delegate.trim()} (delegated by ${username})` };
}

export interface DecisionResult {
  item: WorkItem;
  subjectHash: string | null;
  mergeCommand: string | null;
  /** Items the decision queued: the next item of an approved specification, or a revision of it (WP-ADR-028). */
  queued: Array<{ id: string; description: string }>;
  notices: string[];
}

const approvesSpec = (item: WorkItem): boolean => item.envelope.approves === 'spec';

/**
 * What a decision sets in motion within a specification (WP-ADR-028): approving the spec starts its
 * first item; approving item k starts item k+1 from the approved commit; rejecting a spec with
 * `revise` asks the spec agent for another version with the person's note.
 */
async function followUpOf(db: Queryable, item: WorkItem, decision: 'approved' | 'rejected', subject: Subject | null, note: string | undefined, revise: boolean, now: Date): Promise<{ envelope: WorkItemEnvelope | null; description: string; notice: string | null }> {
  const none = (notice: string | null = null) => ({ envelope: null, description: '', notice });
  const task = specTaskOf(item);
  if (decision === 'rejected') {
    if (task && task.index + 1 < task.total) return none(`Items ${task.index + 2} to ${task.total} of the spec "${task.change}" were not queued.`);
    if (!revise) return none();
    const revision = specRevisionItem(item, note!, now);
    return { envelope: revision, description: `new version of the spec "${String(item.envelope.change)}" with your note`, notice: null };
  }
  if (approvesSpec(item)) {
    const plan = item.envelope.plan as SpecPlan | null;
    if (!subject || !plan) return none('This approval had no specification to build on, so no item was queued. To try again, reject it with --revise.');
    const project = await requireProject(db, item.projectId);
    const first = specTaskItem(item, project, 0, subject.commit, now);
    return { envelope: first, description: `item 1 of ${plan.items.length}: ${first.goal}`, notice: null };
  }
  if (task) {
    if (task.index + 1 >= task.total) return none(`That was the last item of the spec "${task.change}".`);
    if (!subject) return none(`Item ${task.index + 1} of the spec "${task.change}" produced no change to build on: items ${task.index + 2} to ${task.total} were not queued.`);
    const approval = await getWorkItem(db, task.approval_id);
    if (!approval) throw new Error(`The approval ${task.approval_id} of the spec "${task.change}" does not exist.`);
    const project = await requireProject(db, item.projectId);
    const next = specTaskItem(approval, project, task.index + 1, subject.commit, now);
    return { envelope: next, description: `item ${task.index + 2} of ${task.total}: ${next.goal}`, notice: null };
  }
  return none();
}

export async function decideApproval(
  db: Pool,
  itemId: string,
  decision: 'approved' | 'rejected',
  actor: Actor,
  note: string | undefined,
  now: Date,
  options: { revise?: boolean } = {},
): Promise<DecisionResult> {
  const item = await getWorkItem(db, itemId);
  if (!item || item.type !== 'approval') throw new Error(`${itemId} is not an approval item.`);
  const subject = (item.envelope.subject ?? null) as Subject | null;
  const revise = options.revise === true;
  if (revise && (decision !== 'rejected' || !approvesSpec(item))) throw new Error('--revise applies only when rejecting the approval of a spec.');
  if (revise && !note?.trim()) throw new Error('--revise needs --note with the changes you want.');

  if (decision === 'approved' && subject) {
    const reason = staleReason(subject);
    if (reason) throw new StaleApprovalError(`Approval refused: ${reason}. Submit the change again so it is reviewed and tested as it is now.`);
  }
  const subjectHash = subject ? sha256(canonicalJson({ subject, policy: APPROVAL_POLICY_VERSION })) : null;

  const { closed, queued, notices } = await tx(db, async (client) => {
    await client.query(
      'INSERT INTO approvals (work_item_id, decision, subject, subject_hash, decided_by, decided_at, note) VALUES ($1, $2, $3, $4, $5, $6, $7)',
      [itemId, decision, subject ?? {}, subjectHash ?? '', actor.id, now, note ?? null],
    );
    const done = await closeHumanItem(client, itemId, { status: 'completed', verdict: decision === 'approved' ? 'PASSED' : 'FAILED', details: { decision, subjectHash, note: note ?? null, ...(revise ? { revise } : {}) } }, now, actor);
    emit(client, { type: 'approval.decided', actor, occurredAt: now, projectId: item.projectId, workItemId: itemId, payload: { decision, subjectHash, commit: subject?.commit ?? null, policy: APPROVAL_POLICY_VERSION } });
    // In the same transaction: a decision and what it starts are recorded together or not at all.
    const followUp = await followUpOf(client, item, decision, subject, note, revise, now);
    if (followUp.envelope) await submit(client, followUp.envelope, now, actor);
    return {
      closed: done,
      queued: followUp.envelope ? [{ id: followUp.envelope.id, description: followUp.description }] : [],
      notices: followUp.notice ? [followUp.notice] : [],
    };
  });

  // Forward slashes: git accepts them on Windows, and the line then works in bash, PowerShell and cmd alike.
  // A specification is not merged on its own: it reaches the default branch with the items built on it.
  // A base branch that mirrors a team's branch never takes a local merge (WP-ADR-032).
  let mergeCommand: string | null = null;
  if (decision === 'approved' && subject && !approvesSpec(item)) {
    const upstream = (await requireProject(db, item.projectId)).profile.upstream;
    if (upstream) notices.push(`Nothing is merged locally: the base branch mirrors ${upstream.ref} of ${upstream.source}. The change reaches the team as a delivery branch that a person pushes (WP-ADR-032).`);
    else mergeCommand = `git -C "${subject.repo.replace(/\\/g, '/')}" merge --no-ff ${subject.branch}`;
  }
  return { item: closed, subjectHash, mergeCommand, queued, notices };
}

/** Base for a change submitted straight to QA: where its branch left the default branch. */
export function mergeBase(repo: string, defaultBranch: string, commit: string): string {
  return git(repo, 'merge-base', defaultBranch, commit);
}

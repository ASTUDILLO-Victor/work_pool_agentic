// Approvals bound to a hash (WORK-POOL-AGENT.md section 9, M8): a decision covers exactly the
// commit and diff that were reviewed and tested. If the branch moved or the diff changed since,
// the approval is refused as stale. Merging stays a human action (A5): the harness only prints it.
import type { Pool, Queryable } from './db/pool.ts';
import { canonicalJson, emit, tx, type Actor } from './events.ts';
import { branchExists, diffText, git, headSha, sha256 } from './git.ts';
import type { Subject } from './handlers/followups.ts';
import { closeHumanItem, getWorkItem, type WorkItem } from './queue.ts';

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
}

export async function decideApproval(db: Pool, itemId: string, decision: 'approved' | 'rejected', actor: Actor, note: string | undefined, now: Date): Promise<DecisionResult> {
  const item = await getWorkItem(db, itemId);
  if (!item || item.type !== 'approval') throw new Error(`${itemId} is not an approval item.`);
  const subject = (item.envelope.subject ?? null) as Subject | null;

  if (decision === 'approved' && subject) {
    const reason = staleReason(subject);
    if (reason) throw new StaleApprovalError(`Approval refused: ${reason}. Submit the change again so it is reviewed and tested as it is now.`);
  }
  const subjectHash = subject ? sha256(canonicalJson({ subject, policy: APPROVAL_POLICY_VERSION })) : null;

  const closed = await tx(db, async (client) => {
    await client.query(
      'INSERT INTO approvals (work_item_id, decision, subject, subject_hash, decided_by, decided_at, note) VALUES ($1, $2, $3, $4, $5, $6, $7)',
      [itemId, decision, subject ?? {}, subjectHash ?? '', actor.id, now, note ?? null],
    );
    const done = await closeHumanItem(client, itemId, { status: 'completed', verdict: decision === 'approved' ? 'PASSED' : 'FAILED', details: { decision, subjectHash, note: note ?? null } }, now, actor);
    emit(client, { type: 'approval.decided', actor, occurredAt: now, projectId: item.projectId, workItemId: itemId, payload: { decision, subjectHash, commit: subject?.commit ?? null, policy: APPROVAL_POLICY_VERSION } });
    return done;
  });

  // Forward slashes: git accepts them on Windows, and the line then works in bash, PowerShell and cmd alike.
  const mergeCommand = decision === 'approved' && subject ? `git -C "${subject.repo.replace(/\\/g, '/')}" merge --no-ff ${subject.branch}` : null;
  return { item: closed, subjectHash, mergeCommand };
}

/** Base for a change submitted straight to QA: where its branch left the default branch. */
export function mergeBase(repo: string, defaultBranch: string, commit: string): string {
  return git(repo, 'merge-base', defaultBranch, commit);
}

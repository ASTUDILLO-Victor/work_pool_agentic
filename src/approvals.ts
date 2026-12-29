// Approvals bound to a hash (WORK-POOL-AGENT.md section 9, M8): a decision covers exactly the
// commit and diff that were reviewed and tested. If the branch moved or the diff changed since,
// the approval is refused as stale. Merging stays a human action (A5): the harness only prints it.
// On a project whose base branch mirrors a team's branch, approving a change queues its delivery,
// and approving the delivery (A4) gives the person the push to run (WP-ADR-032).
import type { Pool, PoolClient, Queryable } from './db/pool.ts';
import { planDelivery, pushCommand, type PushCommand } from './delivery.ts';
import { canonicalJson, emit, tx, type Actor } from './events.ts';
import { branchExists, diffText, git, headSha, sha256 } from './git.ts';
import { approvalItem, deliveryOf, knowledgeOf, specRevisionItem, specTaskItem, specTaskOf, suiteOverrideOf, ticketOf, type KnowledgeRef, type Subject, type TicketRef } from './handlers/followups.ts';
import { entryStaleReason, knowledgeFor, proposalAfterDecision, type KnowledgeFactory } from './knowledge.ts';
import { readDraftFolder } from './knowledge/draft.ts';
import { describeTarget, sameTarget as sameKnowledgeTarget, targetOf as knowledgeTargetOf, type Recorded } from './knowledge/types.ts';
import { requireProject, upsertProject } from './projects.ts';
import { closeHumanItem, getWorkItem, submit, type WorkItem, type WorkItemEnvelope } from './queue.ts';
import type { SpecPlan } from './spec/plan.ts';
import { draftStaleReason, fileTicket, trackerFor, type Filed, type TrackerFactory } from './tickets.ts';
import { readTicketFolder } from './tracker/draft.ts';
import { sameTarget, targetOf } from './tracker/types.ts';

export const APPROVAL_POLICY_VERSION = 'approval-v1';

export class StaleApprovalError extends Error {
  override name = 'StaleApprovalError';
}

export async function inbox(db: Queryable): Promise<WorkItem[]> {
  // The most urgent first, then what has waited longest: the urgency of a hotfix reaches the person too (WP-ADR-049).
  const { rows } = await db.query<{ id: string }>("SELECT id FROM work_items WHERE pool = 'human' AND status = 'queued' ORDER BY priority, created_at, id");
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
  /** For an approved delivery: the push the person runs with their own credentials (WP-ADR-032). */
  push: PushCommand | null;
  /** Items the decision queued: the next item of an approved specification or a revision of it (WP-ADR-028), a delivery (WP-ADR-032). */
  queued: Array<{ id: string; description: string }>;
  notices: string[];
  /** For an approved ticket (WP-ADR-031): the issue in the tracker, created now or found already there. */
  issue?: Filed | null;
  /** For an approved knowledge base entry (WP-ADR-050): what it became in the base. */
  entry?: Recorded | null;
}

const approvesSpec = (item: WorkItem): boolean => item.envelope.approves === 'spec';
const approvesSuite = (item: WorkItem): boolean => item.envelope.approves === 'suite';

/**
 * Approving a suite change (WP-ADR-041): the project pins the approved version of its suite, and the
 * change that version let QA judge comes to the person next. Refused if the pinned suite moved since
 * the fix started from it. Rejecting leaves everything as it was.
 */
async function decideSuite(client: PoolClient, item: WorkItem, decision: 'approved' | 'rejected', now: Date, actor: Actor): Promise<{ envelope: WorkItemEnvelope | null; description: string; notice: string }> {
  const override = suiteOverrideOf(item)!;
  if (decision === 'rejected') {
    return { envelope: null, description: '', notice: `The suite stays pinned at ${override.from_ref.slice(0, 12)}, and the change's QA stays BLOCKED. The proposed fix is kept on ${override.subject.branch} in ${override.subject.repo}.` };
  }
  const project = await requireProject(client, item.projectId);
  const qa = project.profile.qa;
  if (!qa || qa.suite.repo !== override.subject.repo) throw new StaleApprovalError(`Approval refused: project ${project.id} no longer runs the suite of ${override.subject.repo}.`);
  if (qa.suite.ref !== override.from_ref) throw new StaleApprovalError(`Approval refused: the project pins its suite at ${qa.suite.ref.slice(0, 12)} now, and this fix started from ${override.from_ref.slice(0, 12)}.`);
  await upsertProject(client, project.id, { ...project.profile, qa: { ...qa, suite: { ...qa.suite, ref: override.ref } } }, now, actor);
  emit(client, { type: 'qa.suite_pinned', actor, occurredAt: now, projectId: project.id, workItemId: item.id, payload: { repo: override.subject.repo, from: override.from_ref, to: override.ref, branch: override.subject.branch } });
  const qaRun = item.parentId ? await getWorkItem(client, item.parentId) : null;
  const changeSubject = (item.envelope.change_subject ?? null) as Subject | null;
  if (!qaRun || !changeSubject) return { envelope: null, description: '', notice: `The suite is pinned at ${override.ref.slice(0, 12)}; the change it was fixed for could not be found.` };
  const next = approvalItem(qaRun, changeSubject, `QA passed on ${changeSubject.commit.slice(0, 12)} with the suite now pinned at ${override.ref.slice(0, 12)} (approved in ${item.id}). Decide on the change.`, now);
  return { envelope: next, description: `the change ${changeSubject.branch} at ${changeSubject.commit.slice(0, 12)}, which QA passed with the suite you just approved`, notice: `The project now pins its suite at ${override.ref.slice(0, 12)}. The fix lives on ${override.subject.branch} in ${override.subject.repo}: take it to the team's suite if the suite is theirs.` };
}

/**
 * What a decision sets in motion within a specification (WP-ADR-028): approving the spec starts its
 * first item; approving item k starts item k+1 from the approved commit; rejecting a spec with
 * `revise` asks the spec agent for another version with the person's note.
 */
async function followUpOf(db: Queryable, item: WorkItem, decision: 'approved' | 'rejected', subject: Subject | null, note: string | undefined, revise: boolean, now: Date): Promise<{ envelope: WorkItemEnvelope | null; description: string; notice: string | null }> {
  const none = (notice: string | null = null) => ({ envelope: null, description: '', notice });
  // A push approval carries the spec task of its change, but the specification already moved on when the change was approved.
  if (deliveryOf(item)) return none();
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

const TICKET_LOCK_KEY = 727_031;

/**
 * Deciding on a ticket (WP-ADR-031, an A4 action). Approving covers the draft exactly as it was
 * proposed: if its text or an attachment changed since, or the project now registers its bugs
 * elsewhere, the approval is refused. Only then the tracker is asked: an issue with the same subject
 * is linked, otherwise one is created, and its number goes into the ledger. The tracker call comes
 * before the record, so a record that fails afterwards leaves nothing to undo: approving again finds
 * the issue by its subject. A lock keeps two decisions on the same item from both creating one.
 */
async function decideTicket(db: Pool, item: WorkItem, ticket: TicketRef, decision: 'approved' | 'rejected', actor: Actor, note: string | undefined, now: Date, trackers: TrackerFactory): Promise<DecisionResult> {
  const binding = { ticket: ticket.id, draft_sha256: ticket.draft_sha256, tracker: ticket.tracker };
  const subjectHash = sha256(canonicalJson({ subject: binding, policy: APPROVAL_POLICY_VERSION }));
  const lock = await db.connect();
  try {
    await lock.query('SELECT pg_advisory_lock($1, hashtext($2))', [TICKET_LOCK_KEY, item.id]);
    const current = await getWorkItem(db, item.id);
    if (current?.status !== 'queued') throw new StaleApprovalError(`${item.id} is not waiting for a person (${current?.status ?? 'gone'}).`);

    let filed: Filed | null = null;
    if (decision === 'approved') {
      const again = `Propose it as it is now with: npm run harness -- ticket propose ${item.id}`;
      const stale = draftStaleReason(ticket);
      if (stale) throw new StaleApprovalError(`Approval refused: ${stale}. ${again}`);
      const folder = readTicketFolder(ticket.dir);
      const project = await requireProject(db, item.projectId);
      const tracker = project.profile.tracker;
      if (!tracker || !sameTarget(targetOf(tracker), ticket.tracker)) throw new StaleApprovalError(`Approval refused: project ${project.id} no longer registers its bugs in ${ticket.tracker.kind} ${ticket.tracker.url} (project ${ticket.tracker.project}). ${again}`);
      filed = await fileTicket(trackers(tracker), folder);
    }

    const closed = await tx(db, async (client) => {
      await client.query(
        'INSERT INTO approvals (work_item_id, decision, subject, subject_hash, decided_by, decided_at, note) VALUES ($1, $2, $3, $4, $5, $6, $7)',
        [item.id, decision, binding, subjectHash, actor.id, now, note ?? null],
      );
      const issue = filed ? { issue: filed.issue.id, issue_url: filed.issue.url } : {};
      const done = await closeHumanItem(client, item.id, { status: 'completed', verdict: decision === 'approved' ? 'PASSED' : 'FAILED', details: { decision, subjectHash, note: note ?? null, ...issue } }, now, actor);
      emit(client, { type: 'approval.decided', actor, occurredAt: now, projectId: item.projectId, workItemId: item.id, payload: { decision, subjectHash, commit: null, policy: APPROVAL_POLICY_VERSION } });
      if (filed) {
        emit(client, {
          type: filed.created ? 'tracker.issue_created' : 'tracker.issue_linked',
          actor,
          occurredAt: now,
          projectId: item.projectId,
          workItemId: item.id,
          payload: { ...issue, tracker: ticket.tracker, key: ticket.key, ticket: ticket.id, draft_sha256: ticket.draft_sha256, subject: filed.issue.subject, status: filed.issue.status, tests: ticket.tests, test_keys: ticket.test_keys, qa_item: ticket.qa_item },
        });
      }
      return done;
    });
    const notices = filed
      ? [filed.created
        ? `Created ${filed.issue.id} in ${ticket.tracker.kind}: ${filed.issue.url}`
        : `Nothing was created: ${ticket.tracker.kind} already has an issue with this subject, ${filed.issue.id} (${filed.issue.status}): ${filed.issue.url}. It is recorded as the ticket of this finding.`]
      : [`No ticket was created. The draft stays in ${ticket.dir}.`];
    return { item: closed, subjectHash, mergeCommand: null, push: null, queued: [], notices, issue: filed };
  } finally {
    await lock.query('SELECT pg_advisory_unlock($1, hashtext($2))', [TICKET_LOCK_KEY, item.id]).catch(() => undefined);
    lock.release();
  }
}

const KNOWLEDGE_LOCK_KEY = 727_050;

/**
 * Deciding on a knowledge base entry (WP-ADR-050, an A4 action). Approving covers the draft exactly
 * as it was proposed and the place it was proposed for: if its text changed since, or the project now
 * records elsewhere, the approval is refused. Only then the base is written to, and what it answered
 * goes into the ledger. The write comes before the record: a folder of files finds the entry already
 * there if the record failed and the person approves again; a server is asked again, and its own
 * duplicate detection is what stands between that and a second entry.
 */
async function decideKnowledge(db: Pool, item: WorkItem, knowledge: KnowledgeRef, decision: 'approved' | 'rejected', actor: Actor, note: string | undefined, now: Date, bases: KnowledgeFactory): Promise<DecisionResult> {
  const binding = { knowledge: knowledge.id, draft_sha256: knowledge.draft_sha256, target: knowledge.target };
  const subjectHash = sha256(canonicalJson({ subject: binding, policy: APPROVAL_POLICY_VERSION }));
  const lock = await db.connect();
  try {
    await lock.query('SELECT pg_advisory_lock($1, hashtext($2))', [KNOWLEDGE_LOCK_KEY, item.id]);
    const current = await getWorkItem(db, item.id);
    if (current?.status !== 'queued') throw new StaleApprovalError(`${item.id} is not waiting for a person (${current?.status ?? 'gone'}).`);

    let recorded: Recorded | null = null;
    if (decision === 'approved') {
      const again = `Propose it as it is now with: npm run harness -- knowledge propose ${item.id}`;
      const stale = entryStaleReason(knowledge);
      if (stale) throw new StaleApprovalError(`Approval refused: ${stale}. ${again}`);
      const project = await requireProject(db, item.projectId);
      const profile = project.profile.knowledge;
      const target = profile ? knowledgeTargetOf(profile) : null;
      if (!profile || !target || !sameKnowledgeTarget(target, knowledge.target)) throw new StaleApprovalError(`Approval refused: project ${project.id} no longer records its knowledge in ${describeTarget(knowledge.target)}. ${again}`);
      recorded = await bases(profile).record(readDraftFolder(knowledge.dir, knowledge.target, knowledge.filename ?? undefined).draft);
    }

    const closed = await tx(db, async (client) => {
      await client.query(
        'INSERT INTO approvals (work_item_id, decision, subject, subject_hash, decided_by, decided_at, note) VALUES ($1, $2, $3, $4, $5, $6, $7)',
        [item.id, decision, binding, subjectHash, actor.id, now, note ?? null],
      );
      const entry = recorded ? { entry: recorded.ref } : {};
      const done = await closeHumanItem(client, item.id, { status: 'completed', verdict: decision === 'approved' ? 'PASSED' : 'FAILED', details: { decision, subjectHash, note: note ?? null, ...entry } }, now, actor);
      emit(client, { type: 'approval.decided', actor, occurredAt: now, projectId: item.projectId, workItemId: item.id, payload: { decision, subjectHash, commit: null, policy: APPROVAL_POLICY_VERSION } });
      if (recorded) {
        emit(client, {
          type: recorded.created ? 'knowledge.entry_recorded' : 'knowledge.entry_found',
          actor,
          occurredAt: now,
          projectId: item.projectId,
          workItemId: item.id,
          payload: { ...entry, target: knowledge.target, knowledge: knowledge.id, draft_sha256: knowledge.draft_sha256, key: knowledge.key, source: knowledge.source, title: knowledge.title },
        });
      }
      return done;
    });
    const notices = recorded
      ? [recorded.created
        ? `Registered in the knowledge base (${describeTarget(knowledge.target)}): ${recorded.ref}`
        : `Nothing was written: the knowledge base already had this entry (${recorded.ref}). It is recorded as the entry of this change.`]
      : [`Nothing was written to the knowledge base. The draft stays in ${knowledge.dir}.`];
    return { item: closed, subjectHash, mergeCommand: null, push: null, queued: [], notices, entry: recorded };
  } finally {
    await lock.query('SELECT pg_advisory_unlock($1, hashtext($2))', [KNOWLEDGE_LOCK_KEY, item.id]).catch(() => undefined);
    lock.release();
  }
}

export async function decideApproval(
  db: Pool,
  itemId: string,
  decision: 'approved' | 'rejected',
  actor: Actor,
  note: string | undefined,
  now: Date,
  /** `dataDir`: where the draft of a knowledge base entry is written when the decision closes a change (WP-ADR-050); without it none is drafted. */
  options: { revise?: boolean; trackers?: TrackerFactory; knowledge?: KnowledgeFactory; dataDir?: string } = {},
): Promise<DecisionResult> {
  const item = await getWorkItem(db, itemId);
  if (!item || item.type !== 'approval') throw new Error(`${itemId} is not an approval item.`);
  if (item.status === 'superseded') {
    const { rows } = await db.query<{ by: string }>("SELECT payload->>'by' AS by FROM events WHERE work_item_id = $1 AND type = 'work_item.superseded' ORDER BY seq DESC LIMIT 1", [itemId]);
    throw new StaleApprovalError(`${itemId} was superseded by a newer version of the same change (${rows[0]?.by ?? 'see status'}): decide on that one instead (WP-ADR-038).`);
  }
  const subject = (item.envelope.subject ?? null) as Subject | null;
  const revise = options.revise === true;
  if (revise && (decision !== 'rejected' || !approvesSpec(item))) throw new Error('--revise applies only when rejecting the approval of a spec.');
  if (revise && !note?.trim()) throw new Error('--revise needs --note with the changes you want.');
  const ticket = ticketOf(item);
  if (ticket) return decideTicket(db, item, ticket, decision, actor, note, now, options.trackers ?? trackerFor);
  const knowledge = knowledgeOf(item);
  if (knowledge) return decideKnowledge(db, item, knowledge, decision, actor, note, now, options.knowledge ?? knowledgeFor);

  if (decision === 'approved' && subject) {
    const reason = staleReason(subject);
    if (reason) throw new StaleApprovalError(`Approval refused: ${reason}. Submit the change again so it is reviewed and tested as it is now.`);
  }
  const subjectHash = subject ? sha256(canonicalJson({ subject, policy: APPROVAL_POLICY_VERSION })) : null;
  // A change that closes here gets the draft of its entry for the project's knowledge base (WP-ADR-050).
  const entry = decision === 'approved' && options.dataDir
    ? await proposalAfterDecision(db, options.dataDir, item, await requireProject(db, item.projectId), actor, now)
    : { envelope: null, notice: null };

  const { closed, queued, notices, project } = await tx(db, async (client) => {
    await client.query(
      'INSERT INTO approvals (work_item_id, decision, subject, subject_hash, decided_by, decided_at, note) VALUES ($1, $2, $3, $4, $5, $6, $7)',
      [itemId, decision, subject ?? {}, subjectHash ?? '', actor.id, now, note ?? null],
    );
    const done = await closeHumanItem(client, itemId, { status: 'completed', verdict: decision === 'approved' ? 'PASSED' : 'FAILED', details: { decision, subjectHash, note: note ?? null, ...(revise ? { revise } : {}) } }, now, actor);
    emit(client, { type: 'approval.decided', actor, occurredAt: now, projectId: item.projectId, workItemId: itemId, payload: { decision, subjectHash, commit: subject?.commit ?? null, policy: APPROVAL_POLICY_VERSION } });
    // In the same transaction: a decision and what it starts are recorded together or not at all.
    const followUp = approvesSuite(item) ? await decideSuite(client, item, decision, now, actor) : await followUpOf(client, item, decision, subject, note, revise, now);
    if (followUp.envelope) await submit(client, followUp.envelope, now, actor);
    const queued = followUp.envelope ? [{ id: followUp.envelope.id, description: followUp.description }] : [];
    const notices = followUp.notice ? [followUp.notice] : [];

    // A base branch that mirrors a team's branch never takes a local merge: the change is delivered (WP-ADR-032).
    // A suite change is not delivered: the project pins it, and its own approval of the change follows.
    const project = await requireProject(client, item.projectId);
    if (decision === 'approved' && subject && project.profile.upstream && !deliveryOf(item) && !approvesSuite(item)) {
      const plan = await planDelivery(client, item, project, now);
      if ('problem' in plan) {
        notices.push(`Nothing is merged locally (WP-ADR-032) and nothing is delivered now: ${plan.problem}.`);
      } else {
        await submit(client, plan.envelope, now, actor);
        const target = project.profile.defaultBranch;
        queued.push({ id: plan.envelope.id, description: `delivery to ${target}: the change is replayed on ${target} and checked${project.profile.qa ? ' and tested' : ''} again; then you approve the push` });
      }
    }
    if (entry.envelope) {
      await submit(client, entry.envelope, now, actor);
      queued.push({ id: entry.envelope.id, description: 'the entry that describes this change for the knowledge base: read its draft, then approve or reject it' });
    }
    if (entry.notice) notices.push(entry.notice);
    return { closed: done, queued, notices, project };
  });

  let mergeCommand: string | null = null;
  let push: PushCommand | null = null;
  const delivery = deliveryOf(item);
  if (decision === 'approved' && subject && delivery) {
    push = pushCommand(subject.repo, delivery, subject.commit, String(item.envelope.note ?? ''));
  } else if (decision === 'approved' && subject && !approvesSpec(item) && !approvesSuite(item) && !project.profile.upstream) {
    // Forward slashes: git accepts them on Windows, and the line then works in bash, PowerShell and cmd alike.
    // A specification is not merged on its own: it reaches the default branch with the items built on it.
    mergeCommand = `git -C "${subject.repo.replace(/\\/g, '/')}" merge --no-ff ${subject.branch}`;
  }
  return { item: closed, subjectHash, mergeCommand, push, queued, notices };
}

/** Base for a change submitted straight to QA: where its branch left the default branch. */
export function mergeBase(repo: string, defaultBranch: string, commit: string): string {
  return git(repo, 'merge-base', defaultBranch, commit);
}

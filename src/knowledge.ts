// Registering an approved change in the knowledge base of its project (WP-ADR-050). When a person
// approves a change, the harness drafts the entry that describes it, filled only with what it
// verified. The person approves that draft (an A4 action, bound to the hash of its text and of where
// it goes), and only then the base receives it. A project without a base, or with one that is only
// read, works exactly as before. Reading the base when an item starts is in knowledge/consult.ts.
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { Queryable } from './db/pool.ts';
import { pushUrlOf, withoutCredentials } from './delivery.ts';
import type { Actor } from './events.ts';
import { git } from './git.ts';
import { deliveryOf, knowledgeApprovalItem, knowledgeOf, specTaskOf, suiteFixOf, ticketOf, type KnowledgeRef, type Subject } from './handlers/followups.ts';
import { draftFromFacts, readDraftFolder, writeDraftFolder, type ChangeFacts } from './knowledge/draft.ts';
import { targetOf } from './knowledge/types.ts';
import { requireProject, type Project } from './projects.ts';
import type { ResultEnvelope } from './provider/envelope.ts';
import { getWorkItem, submit, type WorkItem, type WorkItemEnvelope } from './queue.ts';
import { configuredSecrets, redact } from './secrets.ts';

export { knowledgeFor, type KnowledgeFactory } from './knowledge/consult.ts';

export function newEntryId(now: Date): string {
  return `KE-${now.toISOString().slice(0, 10).replace(/-/g, '')}-${crypto.randomBytes(3).toString('hex')}`;
}

const keyOf = (projectId: string, text: string): string => crypto.createHash('sha256').update(`${projectId}\n${text}`).digest('hex').slice(0, 16);
const isUrl = (text: string): boolean => /^[a-z][a-z0-9+.-]*:\/\//i.test(text) || /^[\w.-]+@[\w.-]+:/.test(text);

/** Where the team keeps the code, never a path of this machine: an entry is read by other people. */
function repositoryOf(project: Project): string {
  try {
    const url = project.profile.upstream ? pushUrlOf(project.profile.upstream) : withoutCredentials(git(project.profile.repo, 'config', '--get', 'remote.origin.url'));
    return isUrl(url) ? url : '';
  } catch {
    return '';
  }
}

/**
 * An approval that closes a change: the push approval of a delivery when the project delivers to a
 * team, the approval of the change otherwise. A specification, a suite change, a ticket and an entry
 * are not changes of the product.
 */
export function closesAChange(approval: WorkItem, project: Project): boolean {
  if (approval.type !== 'approval' || !approval.envelope.subject) return false;
  if (approval.envelope.approves !== undefined || ticketOf(approval) || knowledgeOf(approval)) return false;
  return project.profile.upstream ? deliveryOf(approval) !== null : true;
}

type ChainRow = { id: string; type: string; verdict: string | null; envelope: WorkItemEnvelope };

/** What the harness verified about an approved change, gathered from the repository and the ledger. */
export async function changeFacts(db: Queryable, approval: WorkItem, project: Project, decidedBy: string, now: Date): Promise<ChangeFacts> {
  const subject = approval.envelope.subject as Subject | null | undefined;
  if (!subject?.commit) throw new Error(`${approval.id} has no change to describe.`);
  const { rows: chain } = await db.query<ChainRow>(
    `WITH RECURSIVE up AS (
       SELECT id, parent_id, type, verdict, envelope, 0 AS depth FROM work_items WHERE id = $1
       UNION ALL
       SELECT w.id, w.parent_id, w.type, w.verdict, w.envelope, up.depth + 1 FROM work_items w JOIN up ON w.id = up.parent_id
     ) SELECT id, type, verdict, envelope FROM up ORDER BY depth`,
    [approval.id],
  );
  const author = chain.find((row) => (row.type === 'dev' || row.type === 'rework') && !suiteFixOf(row));
  const review = chain.find((row) => row.type === 'review' && row.verdict !== null);
  const qa = chain.find((row) => row.type === 'qa' && row.verdict !== null);

  let account: ResultEnvelope | null = null;
  if (author) {
    const { rows } = await db.query<{ envelope: ResultEnvelope }>('SELECT envelope FROM runs WHERE work_item_id = $1 AND envelope IS NOT NULL ORDER BY started_at DESC, run_id DESC LIMIT 1', [author.id]);
    account = rows[0]?.envelope ?? null;
  }
  let qaFacts: ChangeFacts['qa'] = null;
  if (qa) {
    const counts = await db.query<{ total: number; passed: number; failed: number }>('SELECT total, passed, failed FROM qa_test_runs WHERE work_item_id = $1 ORDER BY id DESC LIMIT 1', [qa.id]);
    const done = await db.query<{ payload: { level?: string } }>("SELECT payload FROM events WHERE work_item_id = $1 AND type = 'work_item.completed' ORDER BY seq DESC LIMIT 1", [qa.id]);
    qaFacts = { item: qa.id, verdict: qa.verdict!, level: done.rows[0]?.payload.level ?? null, total: counts.rows[0]?.total ?? null, passed: counts.rows[0]?.passed ?? null, failed: counts.rows[0]?.failed ?? null };
  }

  const task = specTaskOf(approval);
  const specApproval = task ? await getWorkItem(db, task.approval_id) : null;
  const lines = (output: string): string[] => output.split('\n').map((line) => line.trim()).filter(Boolean);
  const commits = lines(git(subject.repo, 'log', '--reverse', '--format=%H%x09%s', `${subject.base}..${subject.commit}`)).map((line) => {
    const [sha, ...rest] = line.split('\t');
    return { sha: sha!, subject: rest.join('\t') };
  });
  const secrets = configuredSecrets();
  const clean = (text: string): string => redact(text, secrets);
  return {
    project: project.id,
    title: clean(approval.envelope.goal),
    approval: approval.id,
    decidedBy,
    at: now,
    repository: repositoryOf(project),
    branch: subject.branch,
    target: deliveryOf(approval)?.target ?? project.profile.defaultBranch,
    base: subject.base,
    commit: subject.commit,
    commits: commits.map((entry) => ({ sha: entry.sha, subject: clean(entry.subject) })),
    files: lines(git(subject.repo, 'diff', '--name-only', subject.base, subject.commit)),
    request: typeof specApproval?.envelope.request === 'string' ? clean(specApproval.envelope.request) : null,
    spec: task?.change ?? null,
    scenarios: task?.scenarios.map((scenario) => scenario.name) ?? [],
    summary: account?.summary ? clean(account.summary) : null,
    limits: (account?.limits ?? []).map(clean),
    checks: (author?.envelope.checks ?? approval.envelope.checks ?? []).map((check) => [check.command, ...check.args].join(' ')),
    review: review ? { item: review.id, verdict: review.verdict! } : null,
    qa: qaFacts,
  };
}

const whatApprovingDoes = (ref: Pick<KnowledgeRef, 'target'>): string => (ref.target.kind === 'files' ? 'writes the entry' : `calls ${ref.target.tool}`);

/** Writes the draft of the entry of an approved change and returns the approval that proposes it; null when the project's base is only read. */
export function prepareEntry(dataDir: string, project: Project, facts: ChangeFacts, source: WorkItem, now: Date): WorkItemEnvelope | null {
  const profile = project.profile.knowledge;
  const target = profile ? targetOf(profile) : null;
  const draft = profile && target ? draftFromFacts(profile, facts) : null;
  if (!target || !draft) return null;
  const id = newEntryId(now);
  const folder = writeDraftFolder(path.join(dataDir, 'knowledge', id), draft, target);
  const ref: KnowledgeRef = {
    id,
    dir: folder.dir,
    draft_sha256: folder.hash,
    title: facts.title.replace(/\s+/g, ' ').trim(),
    target,
    filename: draft.kind === 'files' ? draft.filename : null,
    key: keyOf(project.id, `change:${source.id}`),
    source: source.id,
  };
  const note = `The change of ${facts.branch} at ${facts.commit.slice(0, 12)} was approved in ${source.id}. Read the draft and complete what it leaves to you; approving ${whatApprovingDoes(ref)} exactly as the draft reads then.`;
  return knowledgeApprovalItem(source, ref, note, now);
}

/**
 * The entry a just approved change proposes on its own. Never throws: the decision stands whatever
 * happens to the draft, and the notice says how to ask for it again.
 */
export async function proposalAfterDecision(db: Queryable, dataDir: string, approval: WorkItem, project: Project, actor: Actor, now: Date): Promise<{ envelope: WorkItemEnvelope | null; notice: string | null }> {
  const profile = project.profile.knowledge;
  if (!profile || !targetOf(profile) || !closesAChange(approval, project)) return { envelope: null, notice: null };
  try {
    return { envelope: prepareEntry(dataDir, project, await changeFacts(db, approval, project, actor.id, now), approval, now), notice: null };
  } catch (error) {
    return { envelope: null, notice: `No knowledge base entry was drafted for this change: ${redact((error as Error).message, configuredSecrets())} Ask for it again with: npm run harness -- knowledge propose ${approval.id}` };
  }
}

export interface ProposedEntry {
  id: string;
  created: boolean;
  knowledge: KnowledgeRef;
}

/** The entry an approval registered, or the one registered for the change it approved, if any. */
export async function entryOfApproval(db: Queryable, approvalId: string): Promise<{ entry: string; approval: string } | null> {
  const { rows } = await db.query<{ work_item_id: string; payload: { entry?: string } }>(
    "SELECT work_item_id, payload FROM events WHERE type IN ('knowledge.entry_recorded', 'knowledge.entry_found') AND (work_item_id = $1 OR payload->>'source' = $1) ORDER BY seq DESC LIMIT 1",
    [approvalId],
  );
  return rows[0]?.payload.entry ? { entry: rows[0].payload.entry, approval: rows[0].work_item_id } : null;
}

/**
 * A person asks for a draft: of a change they already approved, or of a draft they edited, whose
 * approval no longer covers the text. The new proposal supersedes the one still pending.
 */
export async function proposeEntry(db: Queryable, dataDir: string, approvalId: string, now: Date, actor: Actor): Promise<ProposedEntry> {
  const approval = await getWorkItem(db, approvalId);
  if (!approval || approval.type !== 'approval') throw new Error(`${approvalId} is not an approval.`);
  const project = await requireProject(db, approval.projectId);
  const profile = project.profile.knowledge;
  const target = profile ? targetOf(profile) : null;
  if (!profile) throw new Error(`Project ${project.id} declares no knowledge base.`);
  if (!target) throw new Error(`The knowledge base of project ${project.id} is only read: its profile does not say where entries are recorded.`);
  const done = await entryOfApproval(db, approvalId);
  if (done) throw new Error(`${approvalId} already has its entry in the knowledge base (${done.entry}), registered by ${done.approval}. The harness does not edit entries: change it in the base.`);

  let envelope: WorkItemEnvelope | null;
  const previous = knowledgeOf(approval);
  if (previous) {
    const folder = readDraftFolder(previous.dir, target, previous.filename ?? undefined);
    const source = (await getWorkItem(db, previous.source)) ?? approval;
    const ref: KnowledgeRef = { ...previous, draft_sha256: folder.hash, target };
    envelope = knowledgeApprovalItem(source, ref, `The draft of ${approvalId} as it reads now (${folder.hash.slice(0, 12)}). Approving ${whatApprovingDoes(ref)} exactly as it reads then.`, now);
  } else {
    if (!closesAChange(approval, project)) throw new Error(`${approvalId} does not close a change of ${project.id}${project.profile.upstream ? ': on a project that delivers to a team, the entry belongs to the approval of the push' : ''}.`);
    const { rows } = await db.query<{ decision: string; decided_by: string; decided_at: Date }>('SELECT decision, decided_by, decided_at FROM approvals WHERE work_item_id = $1 ORDER BY id DESC LIMIT 1', [approvalId]);
    if (rows[0]?.decision !== 'approved') throw new Error(`${approvalId} was not approved: there is no change to register.`);
    envelope = prepareEntry(dataDir, project, await changeFacts(db, approval, project, rows[0].decided_by, rows[0].decided_at), approval, now);
  }
  if (!envelope) throw new Error(`No draft could be written for ${approvalId}.`);
  const proposed = envelope.knowledge as KnowledgeRef;
  // The same text already waiting for the person is the same proposal.
  const { rows: waiting } = await db.query<{ id: string }>(
    "SELECT id FROM work_items WHERE type = 'approval' AND status = 'queued' AND project_id = $1 AND envelope->'knowledge'->>'key' = $2 AND envelope->'knowledge'->>'draft_sha256' = $3 ORDER BY created_at DESC LIMIT 1",
    [project.id, proposed.key, proposed.draft_sha256],
  );
  const same = waiting[0] ? knowledgeOf((await getWorkItem(db, waiting[0].id))!) : null;
  if (waiting[0] && same) {
    if (same.dir !== proposed.dir) fs.rmSync(proposed.dir, { recursive: true, force: true });
    return { id: waiting[0].id, created: false, knowledge: same };
  }
  let queued = await submit(db, envelope, now, actor);
  if (!queued.created) {
    // That text was proposed before and decided (rejected): asking for it again is a new proposal.
    envelope = { ...envelope, idempotency_key: `${envelope.idempotency_key}:${now.toISOString()}` };
    queued = await submit(db, envelope, now, actor);
  }
  return { id: queued.id, created: queued.created, knowledge: proposed };
}

/** Why the draft on disk is no longer the one an approval covers, if it is not: it changed, or it cannot be read. */
export function entryStaleReason(ref: KnowledgeRef): string | null {
  try {
    const now = readDraftFolder(ref.dir, ref.target, ref.filename ?? undefined).hash;
    return now === ref.draft_sha256 ? null : `the draft changed after it was proposed (${ref.draft_sha256.slice(0, 12)} then, ${now.slice(0, 12)} now)`;
  } catch (error) {
    return (error as Error).message;
  }
}

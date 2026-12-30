// Product bugs for the team's tracker (WP-ADR-031 and 042, WORK-POOL-AGENT.md section 7.3). The
// failed QA tests of a run whose cause is the product become one draft of a ticket, written with the
// team's template. A person approves the draft (A4), bound to the hash of its text and attachments;
// only then the harness looks for an issue with the same subject and, if there is none, creates it
// and records its number. Failures blamed on data, automation or the environment never produce a draft.
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { Queryable } from './db/pool.ts';
import { emit, tx, type Actor } from './events.ts';
import { deliveryOf, suiteOverrideOf, ticketApprovalItem, ticketOf, type Subject, type TicketRef } from './handlers/followups.ts';
import type { Classification, FailureCause } from './handlers/lead.ts';
import { requireProject, type Project } from './projects.ts';
import { getWorkItem, submit, type Verdict, type WorkItem, type WorkItemEnvelope } from './queue.ts';
import { configuredSecrets, redact, resolveSecrets } from './secrets.ts';
import { ATTACHMENTS_DIR, DRAFT_FILE, draftFromQaFailures, MAX_ATTACHMENT_BYTES, parseDraft, readTicketFolder, readTicketTemplate, writeTicketFolder, type QaProductFailure, type TicketFolder } from './tracker/draft.ts';
import { JiraAdapter } from './tracker/jira.ts';
import { RedmineAdapter } from './tracker/redmine.ts';
import { DEFAULT_TRACKER_SECRET, targetOf, type TicketAttachment, type TrackerAdapter, type TrackerIssue, type TrackerProfile } from './tracker/types.ts';

const SUITE_OUTPUT_FILE = 'suite-output.txt';
const MAX_OUTPUT_CHARS = 200_000;

export type TrackerFactory = (profile: TrackerProfile) => TrackerAdapter;

/** The adapter of a profile, with the credential read from its secret file (WP-ADR-021 and 043). No agent ever gets it. */
export const trackerFor: TrackerFactory = (profile) => {
  const name = profile.secret ?? DEFAULT_TRACKER_SECRET[profile.kind];
  const credential = resolveSecrets([name])[name]!;
  return profile.kind === 'jira' ? new JiraAdapter(profile, credential) : new RedmineAdapter(profile, credential);
};

const sameText = (a: string, b: string): boolean => a.replace(/\s+/g, ' ').trim().toLowerCase() === b.replace(/\s+/g, ' ').trim().toLowerCase();
const keyOf = (projectId: string, text: string): string => crypto.createHash('sha256').update(`${projectId}\n${text.replace(/\s+/g, ' ').trim().toLowerCase()}`).digest('hex').slice(0, 16);

/** Names a failed test of a project across QA runs, whatever its capitals and the spaces around and inside it. */
export const testKey = (projectId: string, test: string): string => keyOf(projectId, `test:${test.trim()}`);

export function newTicketId(now: Date): string {
  return `TK-${now.toISOString().slice(0, 10).replace(/-/g, '')}-${crypto.randomBytes(3).toString('hex')}`;
}

export interface KnownIssue {
  issue: string;
  url: string;
  /** The approval that created or linked it; null when a person linked the test by hand. */
  approval: string | null;
}

const TRACKER_EVENTS = "type IN ('tracker.issue_created', 'tracker.issue_linked')";
const UNLINKED = 'tracker.issue_unlinked';
type IssueRow = { type?: string; work_item_id: string | null; payload: { issue?: string; issue_url?: string; tests?: string[]; test_keys?: string[] } };
const toKnown = (row: IssueRow | undefined): KnownIssue | null => (row?.payload.issue ? { issue: row.payload.issue, url: row.payload.issue_url ?? '', approval: row.work_item_id } : null);
const origin = (known: KnownIssue): string => (known.approval ? `from ${known.approval}` : 'linked by a person');

/** The ticket that reports a failed test of this project now: its latest link, unless a person took it back. */
export async function knownIssueOfTest(db: Queryable, projectId: string, key: string): Promise<KnownIssue | null> {
  const { rows } = await db.query<IssueRow>(
    `SELECT type, work_item_id, payload FROM events WHERE project_id = $1 AND type IN ('tracker.issue_created', 'tracker.issue_linked', '${UNLINKED}') AND payload->'test_keys' ? $2 ORDER BY seq DESC LIMIT 1`,
    [projectId, key],
  );
  return rows[0]?.type === UNLINKED ? null : toKnown(rows[0]);
}

export interface KnownTest extends KnownIssue {
  test: string;
}

/** Every test of a project that has a ticket now, by name. */
export async function knownTests(db: Queryable, projectId: string): Promise<KnownTest[]> {
  const { rows } = await db.query<IssueRow>(`SELECT type, work_item_id, payload FROM events WHERE project_id = $1 AND type IN ('tracker.issue_created', 'tracker.issue_linked', '${UNLINKED}') ORDER BY seq`, [projectId]);
  const byKey = new Map<string, KnownTest>();
  for (const row of rows) {
    const keys = row.payload.test_keys ?? [];
    keys.forEach((key, index) => {
      const known = toKnown(row);
      if (row.type === UNLINKED || !known) byKey.delete(key);
      else byKey.set(key, { ...known, test: row.payload.tests?.[index] ?? key });
    });
  }
  return [...byKey.values()].sort((a, b) => a.test.localeCompare(b.test));
}

/**
 * A person says an issue the tracker already has explains a failing test (section 7.4): while that
 * issue stays open, the failure is an expected one. The tracker is asked first, because an issue that
 * does not exist or is closed explains nothing.
 */
export async function linkTestToIssue(db: Queryable, link: { projectId: string; test: string; issue: string; note?: string }, now: Date, actor: Actor, trackers: TrackerFactory = trackerFor): Promise<{ issue: TrackerIssue; replaced: KnownIssue | null }> {
  const test = link.test.trim();
  if (!test) throw new Error('ticket link needs --test "<the name of the test, as the suite reports it>".');
  const project = await requireProject(db, link.projectId);
  const tracker = project.profile.tracker;
  if (!tracker) throw new Error(`Project ${project.id} declares no tracker, so it has no issue to link a test to.`);
  const issue = await trackers(tracker).status(link.issue);
  if (!issue) throw new Error(`${tracker.kind} has no issue ${link.issue}, or this account cannot see it.`);
  if (issue.closed) throw new Error(`${issue.id} is ${issue.status} (closed): a closed issue does not explain a failing test.`);
  const key = testKey(project.id, test);
  const replaced = await knownIssueOfTest(db, project.id, key);
  await tx(db, async (client) => {
    emit(client, { type: 'tracker.issue_linked', actor, occurredAt: now, projectId: project.id, payload: { issue: issue.id, issue_url: issue.url, tracker: targetOf(tracker), subject: issue.subject, status: issue.status, tests: [test], test_keys: [key], manual: true, note: link.note?.trim() || null } });
  });
  return { issue, replaced };
}

/** A person takes a link back: the test has no ticket any more, and its failure counts again. */
export async function unlinkTest(db: Queryable, projectId: string, test: string, note: string, now: Date, actor: Actor): Promise<KnownIssue> {
  if (!note.trim()) throw new Error('ticket unlink needs --note with the reason.');
  const key = testKey(projectId, test.trim());
  const known = await knownIssueOfTest(db, projectId, key);
  if (!known) throw new Error(`"${test.trim()}" has no ticket in project ${projectId}.`);
  await tx(db, async (client) => {
    emit(client, { type: UNLINKED, actor, occurredAt: now, projectId, payload: { issue: known.issue, issue_url: known.url, tests: [test.trim()], test_keys: [key], note: note.trim() } });
  });
  return known;
}

/** The ticket a proposal with this key already became. */
async function knownIssueOfProposal(db: Queryable, projectId: string, key: string): Promise<KnownIssue | null> {
  const { rows } = await db.query<IssueRow>(`SELECT work_item_id, payload FROM events WHERE project_id = $1 AND ${TRACKER_EVENTS} AND payload->>'key' = $2 ORDER BY seq DESC LIMIT 1`, [projectId, key]);
  return toKnown(rows[0]);
}

/** The issue an approval created or linked, if it did. */
export async function issueOfApproval(db: Queryable, approvalId: string): Promise<KnownIssue | null> {
  const { rows } = await db.query<IssueRow>(`SELECT work_item_id, payload FROM events WHERE work_item_id = $1 AND ${TRACKER_EVENTS} ORDER BY seq DESC LIMIT 1`, [approvalId]);
  return toKnown(rows[0]);
}

interface QaFacts {
  project: Project;
  qaItem: WorkItem;
  level: string;
  evidenceManifestSha256: string | null;
  suiteOutput: string | null;
  dataDir: string;
  now: Date;
}

function ticketRef(id: string, folder: TicketFolder, tracker: TrackerProfile, key: string, projectId: string, tests: string[], qaItem: string | null): TicketRef {
  return {
    id,
    dir: folder.dir,
    draft_sha256: folder.hash,
    subject: folder.draft.subject,
    priority: folder.draft.priority,
    attachments: folder.attachments.map((attachment) => attachment.filename),
    tracker: targetOf(tracker),
    key,
    tests,
    test_keys: tests.map((test) => testKey(projectId, test)),
    qa_item: qaItem,
  };
}

/**
 * Writes the draft of the product failures of one QA run and returns the approval that proposes it.
 * `key` names the proposal: the next one with the same key replaces it while it is pending.
 */
function prepareQaTicket(facts: QaFacts, failures: QaProductFailure[], key: string): WorkItemEnvelope {
  const { project, qaItem, now } = facts;
  const tracker = project.profile.tracker!;
  const qa = project.profile.qa;
  const subject = qaItem.envelope.subject as Subject;
  const secrets = configuredSecrets();
  const output = facts.suiteOutput?.trim() ? redact(facts.suiteOutput.slice(-MAX_OUTPUT_CHARS), secrets) : null;
  const attachments: TicketAttachment[] = output ? [{ filename: SUITE_OUTPUT_FILE, content: Buffer.from(output) }] : [];
  const draft = draftFromQaFailures({
    module: tracker.module ?? project.id,
    failures: failures.map((failure) => ({ test: failure.test, message: redact(failure.message, secrets), leadReason: failure.leadReason === null ? null : redact(failure.leadReason, secrets) })),
    qaItem: qaItem.id,
    commit: subject.commit,
    branch: subject.branch,
    level: facts.level,
    resourceId: qa?.environment.resourceId ?? 'unknown',
    suiteKind: qa?.suite.kind ?? 'unknown',
    suiteRef: suiteOverrideOf(qaItem)?.ref ?? qa?.suite.ref ?? 'unknown',
    evidenceManifestSha256: facts.evidenceManifestSha256,
    attachments: attachments.map((attachment) => attachment.filename),
    at: now,
  }, readTicketTemplate(project.profile.tickets?.template));
  const id = newTicketId(now);
  const folder = writeTicketFolder(path.join(facts.dataDir, 'tickets', id), draft, attachments);
  const ticket = ticketRef(id, folder, tracker, key, project.id, failures.map((failure) => failure.test), qaItem.id);
  const what = failures.length === 1 ? `"${failures[0]!.test}"` : `${failures.length} failed tests`;
  const note = `QA ${qaItem.id} failed on ${subject.commit.slice(0, 12)} because of the product: ${what}. Read the draft and complete what it lists as missing; approving creates the ticket exactly as it reads then.`;
  return ticketApprovalItem(project, qaItem, ticket, note, now);
}

export interface QaProposal {
  /** The approval of the draft; null when the run has nothing new to report. */
  envelope: WorkItemEnvelope | null;
  /** Product failures that already have a ticket: they are not reported again. */
  known: Array<{ test: string; issue: string; url: string }>;
}

const NO_PROPOSAL: QaProposal = { envelope: null, known: [] };

/** Splits product failures into the ones that already have a ticket and the ones to report. */
async function unreported(db: Queryable, projectId: string, failures: QaProductFailure[]): Promise<{ fresh: QaProductFailure[]; known: QaProposal['known'] }> {
  const fresh: QaProductFailure[] = [];
  const known: QaProposal['known'] = [];
  for (const failure of failures) {
    const issue = await knownIssueOfTest(db, projectId, testKey(projectId, failure.test));
    if (issue) known.push({ test: failure.test, issue: issue.issue, url: issue.url });
    else fresh.push(failure);
  }
  return { fresh, known };
}

/**
 * The draft a finished QA run proposes on its own: one per run, with every product failure that has no
 * ticket yet. Only when the tested commit is the base itself: then the defect is in what the team
 * already has. A failing change under way is fixed by its rework, not reported; the person can still
 * propose a ticket for it by hand. Only failures the Lead itself blamed on the product count: one it
 * did not classify is a product failure by default, not a finding.
 */
export async function proposalForQa(db: Queryable, run: QaFacts & { verdict: Verdict | null; classification: Classification | null }): Promise<QaProposal> {
  const { project, qaItem } = run;
  const subject = qaItem.envelope.subject as Subject | undefined;
  if (!project.profile.tracker || run.verdict !== 'FAILED' || !run.classification || !subject) return NO_PROPOSAL;
  if (subject.commit !== subject.base || deliveryOf(qaItem) || suiteOverrideOf(qaItem)) return NO_PROPOSAL;
  const product = run.classification.failures.filter((failure) => failure.cause === 'product' && failure.classified);
  const { fresh, known } = await unreported(db, project.id, product.map((failure) => ({ test: failure.test, message: failure.message, leadReason: failure.reason })));
  // One pending draft per branch: a later run of the same branch replaces it.
  return { envelope: fresh.length > 0 ? prepareQaTicket(run, fresh, keyOf(project.id, `qa-branch:${subject.branch}`)) : null, known };
}

export interface Proposed {
  id: string;
  created: boolean;
  ticket: TicketRef;
}

async function queue(db: Queryable, envelope: WorkItemEnvelope, now: Date, actor: Actor): Promise<Proposed> {
  const queued = await submit(db, envelope, now, actor);
  return { id: queued.id, created: queued.created, ticket: envelope.ticket as TicketRef };
}

const readJson = <T>(file: string): T | null => {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8')) as T;
  } catch {
    return null;
  }
};

/**
 * A person asks for the draft of a finished QA item, whatever branch it tested: one named failed
 * test, or every failed test that may be a product bug and has no ticket yet. Refused for a failure
 * the Lead blamed on data, automation or the environment: that is not a product bug by the team's standard.
 */
export async function proposeFromQaItem(db: Queryable, dataDir: string, qaItemId: string, test: string | undefined, now: Date, actor: Actor): Promise<Proposed> {
  const qaItem = await getWorkItem(db, qaItemId);
  if (!qaItem || qaItem.type !== 'qa') throw new Error(`${qaItemId} is not a QA item.`);
  if (!['completed', 'failed', 'blocked'].includes(qaItem.status)) throw new Error(`${qaItemId} has not finished (${qaItem.status}).`);
  const project = await requireProject(db, qaItem.projectId);
  if (!project.profile.tracker) throw new Error(`Project ${project.id} declares no tracker. Set one with: npm run harness -- project tracker ${project.id} --redmine <url> (or --jira <url>) --project <identifier or key> --issue-type <id>`);
  const { rows } = await db.query<{ details: { failures?: Array<{ name: string; message: string }> } }>('SELECT details FROM qa_test_runs WHERE work_item_id = $1 ORDER BY id DESC LIMIT 1', [qaItemId]);
  const failures = rows[0]?.details.failures ?? [];
  if (failures.length === 0) throw new Error(`${qaItemId} has no failed test to report.`);
  const evidenceDir = path.join(dataDir, 'evidence', qaItemId);
  const classified = readJson<{ failures?: Array<{ test: string; cause: FailureCause; reason: string; classified: boolean }> }>(path.join(evidenceDir, 'classification.json'))?.failures ?? [];
  const leadOf = (name: string) => classified.find((entry) => entry.test === name) ?? null;
  const toFailure = (failure: { name: string; message: string }): QaProductFailure => {
    const lead = leadOf(failure.name);
    return { test: failure.name, message: failure.message, leadReason: lead?.classified ? lead.reason : null };
  };

  let chosen: QaProductFailure[];
  if (test !== undefined) {
    const named = failures.find((failure) => sameText(failure.name, test));
    if (!named) throw new Error(`${qaItemId} has no failed test named "${test}". Its failed tests:\n${failures.map((failure) => `  - ${failure.name}`).join('\n')}`);
    const lead = leadOf(named.name);
    if (lead && lead.cause !== 'product') throw new Error(`The QA Lead blamed "${named.name}" on ${lead.cause} (${lead.reason}): that is not a product bug, so it gets no ticket.`);
    const known = await knownIssueOfTest(db, project.id, testKey(project.id, named.name));
    if (known) throw new Error(`"${named.name}" already has a ticket: ${known.issue} (${known.url}), ${origin(known)}.`);
    chosen = [toFailure(named)];
  } else {
    const candidates = failures.filter((failure) => (leadOf(failure.name)?.cause ?? 'product') === 'product').map(toFailure);
    if (candidates.length === 0) throw new Error(`${qaItemId} has no failed test that may be a product bug: the QA Lead blamed them all on data, automation or the environment.`);
    const { fresh, known } = await unreported(db, project.id, candidates);
    if (fresh.length === 0) throw new Error(`Every failed test of ${qaItemId} that may be a product bug already has a ticket: ${[...new Set(known.map((entry) => `${entry.issue} (${entry.url})`))].join(', ')}.`);
    chosen = fresh;
  }

  const completion = await db.query<{ payload: { level?: string } }>("SELECT payload FROM events WHERE work_item_id = $1 AND type = 'work_item.completed' ORDER BY seq DESC LIMIT 1", [qaItemId]);
  const manifest = path.join(evidenceDir, 'manifest.json');
  const outputFile = path.join(evidenceDir, SUITE_OUTPUT_FILE);
  // Its own key: what a person asks for does not replace, nor is replaced by, what a run proposes.
  const key = keyOf(project.id, `qa-item:${qaItemId}:${test === undefined ? '*' : chosen[0]!.test}`);
  const envelope = prepareQaTicket({
    project,
    qaItem,
    level: completion.rows[0]?.payload.level ?? 'unknown',
    evidenceManifestSha256: fs.existsSync(manifest) ? crypto.createHash('sha256').update(fs.readFileSync(manifest)).digest('hex') : null,
    suiteOutput: fs.existsSync(outputFile) ? fs.readFileSync(outputFile, 'utf8') : null,
    dataDir,
    now,
  }, chosen, key);
  return queue(db, envelope, now, actor);
}

/**
 * The person edited a draft: its approval no longer covers the text. This proposes the draft as it
 * reads now, in a new approval that supersedes the pending one.
 */
export async function proposeAgain(db: Queryable, approvalId: string, now: Date, actor: Actor): Promise<Proposed> {
  const approval = await getWorkItem(db, approvalId);
  const previous = approval ? ticketOf(approval) : null;
  if (!approval || !previous) throw new Error(`${approvalId} is not the approval of a ticket.`);
  const done = await issueOfApproval(db, approvalId);
  if (done) throw new Error(`${approvalId} already registered ${done.issue} (${done.url}). The harness does not edit tickets: change it in the tracker.`);
  const project = await requireProject(db, approval.projectId);
  if (!project.profile.tracker) throw new Error(`Project ${project.id} declares no tracker any more.`);
  const folder = readTicketFolder(previous.dir);
  const parent = approval.parentId ? await getWorkItem(db, approval.parentId) : null;
  const ticket = ticketRef(previous.id, folder, project.profile.tracker, previous.key, project.id, previous.tests, previous.qa_item);
  const note = `The draft of ${approvalId} as it reads now (${folder.hash.slice(0, 12)}).${typeof approval.envelope.note === 'string' ? ` ${approval.envelope.note}` : ''}`;
  return queue(db, ticketApprovalItem(project, parent, ticket, note, now), now, actor);
}

/** A finding that does not come from a QA run: the person wrote the draft, in the format of draft.md. */
export async function proposeFromFile(db: Queryable, dataDir: string, projectId: string, file: string, attach: string[], now: Date, actor: Actor): Promise<Proposed> {
  const project = await requireProject(db, projectId);
  if (!project.profile.tracker) throw new Error(`Project ${project.id} declares no tracker.`);
  if (!fs.existsSync(file)) throw new Error(`There is no file ${file}.`);
  const draft = parseDraft(fs.readFileSync(file, 'utf8'));
  const attachments = attach.map((source): TicketAttachment => {
    if (!fs.existsSync(source) || !fs.statSync(source).isFile()) throw new Error(`The attachment ${source} is not a file.`);
    if (fs.statSync(source).size > MAX_ATTACHMENT_BYTES) throw new Error(`The attachment ${source} is larger than ${MAX_ATTACHMENT_BYTES} bytes.`);
    return { filename: path.basename(source), content: fs.readFileSync(source) };
  });
  const key = keyOf(project.id, `subject:${draft.subject}`);
  const known = await knownIssueOfProposal(db, project.id, key);
  if (known) throw new Error(`A ticket with that subject was already registered: ${known.issue} (${known.url}), ${origin(known)}.`);
  const id = newTicketId(now);
  const folder = writeTicketFolder(path.join(dataDir, 'tickets', id), draft, attachments);
  const ticket = ticketRef(id, folder, project.profile.tracker, key, project.id, [], null);
  return queue(db, ticketApprovalItem(project, null, ticket, `A finding written by ${actor.id}. Approving creates the ticket exactly as the draft reads then.`, now), now, actor);
}

export interface Filed {
  issue: TrackerIssue;
  /** False when an issue with the same subject already existed: nothing was created. */
  created: boolean;
}

/** Looks for an issue with the same subject; creates one only if there is none. An open one wins over a closed one. */
export async function fileTicket(adapter: TrackerAdapter, folder: TicketFolder): Promise<Filed> {
  const same = (await adapter.search(folder.draft.subject)).filter((issue) => sameText(issue.subject, folder.draft.subject));
  const existing = same.find((issue) => !issue.closed) ?? same[0];
  if (existing) return { issue: existing, created: false };
  const attachments = folder.attachments.map((entry): TicketAttachment => ({ filename: entry.filename, content: fs.readFileSync(entry.path) }));
  return { issue: await adapter.create(folder.draft, attachments), created: true };
}

/** Why the draft on disk is no longer the one an approval covers, if it is not: it changed, or it cannot be read. */
export function draftStaleReason(ticket: TicketRef): string | null {
  try {
    const now = readTicketFolder(ticket.dir).hash;
    return now === ticket.draft_sha256 ? null : `the draft or its attachments changed after it was proposed (${ticket.draft_sha256.slice(0, 12)} then, ${now.slice(0, 12)} now)`;
  } catch (error) {
    return (error as Error).message;
  }
}

/** Where the draft of a ticket lives, for the person to read or edit. */
export const draftPath = (ticket: TicketRef): string => path.join(ticket.dir, DRAFT_FILE);
export const attachmentsPath = (ticket: TicketRef): string => path.join(ticket.dir, ATTACHMENTS_DIR);

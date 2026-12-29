// Handoffs between pools (WORK-POOL-AGENT.md section 8): every arrow of the circuit is a new work
// item with parent_id, never a conversation.
import crypto from 'node:crypto';
import type { Queryable } from '../db/pool.ts';
import { describeTarget, type KnowledgeTarget } from '../knowledge/types.ts';
import type { Project } from '../projects.ts';
import type { VerificationLevel } from '../qa/adapters.ts';
import type { WorkItem, WorkItemEnvelope } from '../queue.ts';
import type { SpecPlan } from '../spec/plan.ts';
import type { TrackerTarget } from '../tracker/types.ts';

/** What gets reviewed, tested and approved: one commit of the project, compared with its base. */
export interface Subject {
  repo: string;
  branch: string;
  base: string;
  commit: string;
  diff_sha256: string;
}

export const MAX_REWORK_CYCLES = 2;

export function newItemId(now: Date): string {
  const day = now.toISOString().slice(0, 10).replace(/-/g, '');
  return `WI-${day}-${crypto.randomBytes(3).toString('hex')}`;
}

/**
 * Rework items of the change in the chain from the root down to this item (inclusive). A suite rework
 * (WP-ADR-041) fixes the suite, not the change: it does not use up the change's cycles.
 */
export async function reworkCount(db: Queryable, itemId: string): Promise<number> {
  const { rows } = await db.query<{ n: number }>(
    `WITH RECURSIVE up AS (
       SELECT id, parent_id, type, envelope FROM work_items WHERE id = $1
       UNION ALL
       SELECT w.id, w.parent_id, w.type, w.envelope FROM work_items w JOIN up ON w.id = up.parent_id
     ) SELECT count(*) FILTER (WHERE type = 'rework' AND NOT envelope ? 'fixes_suite')::int AS n FROM up`,
    [itemId],
  );
  return rows[0]?.n ?? 0;
}

/** Suite reworks in the chain up to this item: one per chain, so a suite that cannot be fixed goes to the person. */
export async function suiteFixCount(db: Queryable, itemId: string): Promise<number> {
  const { rows } = await db.query<{ n: number }>(
    `WITH RECURSIVE up AS (
       SELECT id, parent_id, envelope FROM work_items WHERE id = $1
       UNION ALL
       SELECT w.id, w.parent_id, w.envelope FROM work_items w JOIN up ON w.id = up.parent_id
     ) SELECT count(*) FILTER (WHERE envelope ? 'fixes_suite')::int AS n FROM up`,
    [itemId],
  );
  return rows[0]?.n ?? 0;
}

/**
 * The product contract the change must satisfy: QA failures seen anywhere up the chain. It travels
 * to every later item, so a developer or reviewer never "fixes" the change by contradicting it
 * (seen in the first real QA-failure demo: a reviewer asked to rewrite the tests to match the bug).
 */
export function contractOf(item: WorkItem): string[] {
  return Array.isArray(item.envelope.contract) ? (item.envelope.contract as string[]) : [];
}

/** Baseline test files a person reopened for this item (WP-ADR-022). */
export function reopenedOf(item: WorkItem): string[] {
  return Array.isArray(item.envelope.reopened) ? (item.envelope.reopened as string[]) : [];
}

/** The part of an approved specification a dev item implements (WP-ADR-028). */
export interface SpecTask {
  /** The approval of the specification: the plan and the scenarios live in its envelope. */
  approval_id: string;
  change: string;
  index: number;
  total: number;
  tasks: string[];
  scenarios: Array<{ name: string; text: string }>;
}

export function specTaskOf(item: WorkItem): SpecTask | null {
  return (item.envelope.spec_task as SpecTask | undefined) ?? null;
}

/** What a delivery item replays (WP-ADR-032): the commits of an approved chain that the base branch lacks. */
export interface DeliveryRequest {
  /** The approval of the change. */
  approval_id: string;
  /** Approved head of the chain. */
  commit: string;
  /** Where the chain started: what is reachable from here is not part of the change. */
  chain_base: string;
  /** Head of the base branch when the delivery was queued; the handler replays on the head it finds. */
  queued_on: string;
}

export function deliveryRequestOf(item: WorkItem): DeliveryRequest | null {
  return (item.envelope.delivers as DeliveryRequest | undefined) ?? null;
}

/**
 * A change on its way to the team (WP-ADR-032): replayed onto the mirrored base branch as `branch`,
 * which a person pushes to `push_url` as a draft merge request into `target`.
 */
export interface Delivery {
  approval_id: string;
  branch: string;
  target: string;
  /** Head of the base branch the change was replayed on. */
  base: string;
  /** Where the person pushes; never carries credentials. */
  push_url: string;
  title: string;
  /** Each commit of the chain and the commit it became on the base. */
  replayed: Array<{ from: string; to: string }>;
  /** Head of the team's branch at delivery time, when the mirror was already behind it. */
  upstream_ahead: string | null;
}

export function deliveryOf(item: WorkItem): Delivery | null {
  return (item.envelope.delivery as Delivery | undefined) ?? null;
}

/** What a deploy_request asks a person to put on a QA environment (WP-ADR-033). */
export interface DeploymentAsk {
  /** candidate: the change under QA; restore: the baseline, after QA. */
  purpose: 'candidate' | 'restore';
  /** The QA item the environment is held for: it owns the environment lease from claim to restore. */
  qa_item: string;
  resource_id: string;
  url: string;
  /** Exactly this commit, never "the branch". */
  commit: string;
  branch: string | null;
  /** Lowest verification level that counts for the risk of the change. */
  minimum: VerificationLevel;
  /** The request package the person follows. */
  package_dir: string;
  /** A candidate request nobody claimed by then is cancelled. */
  expires_at: string;
}

export function deploymentAskOf(item: WorkItem): DeploymentAsk | null {
  return (item.envelope.deploys as DeploymentAsk | undefined) ?? null;
}

/**
 * Which version of which change an item belongs to (WP-ADR-038). `key` names the change (a branch sent
 * to QA, the delivery of an approval); `origin` is the item where this version entered, and `at` when.
 * A newer origin for the same key supersedes whatever of the older one has not started.
 */
export interface ChangeRef {
  key: string;
  origin: string;
  at: string;
}

export function changeOf(item: Pick<WorkItem, 'envelope'>): ChangeRef | null {
  return (item.envelope.change as ChangeRef | undefined) ?? null;
}

export const newChange = (key: string, origin: string, now: Date): ChangeRef => ({ key, origin, at: now.toISOString() });

/** The words a person gave to search the project's knowledge base for, instead of the ones the harness takes from the goal (WP-ADR-050). */
export function knowledgeQueryOf(item: Pick<WorkItem, 'envelope'>): string | null {
  const query = item.envelope.knowledge_query;
  return typeof query === 'string' && query.trim() ? query.trim() : null;
}

function child(parent: WorkItem, now: Date, type: WorkItemEnvelope['type'], pool: string, fields: Partial<WorkItemEnvelope>): WorkItemEnvelope {
  const contract = contractOf(parent);
  const reopened = reopenedOf(parent);
  const specTask = specTaskOf(parent);
  const delivery = deliveryOf(parent);
  const change = changeOf(parent);
  const knowledgeQuery = knowledgeQueryOf(parent);
  return {
    // The whole chain of a version of a change is superseded together by a newer version (WP-ADR-038).
    ...(change ? { change } : {}),
    // What the person said to search the knowledge base for reaches every agent of the chain (WP-ADR-050).
    ...(knowledgeQuery ? { knowledge_query: knowledgeQuery } : {}),
    ...(contract.length > 0 ? { contract } : {}),
    // Reopened baseline test files stay reopened down the chain, so reviewer and rework see them (WP-ADR-022).
    ...(reopened.length > 0 ? { reopened } : {}),
    // The acceptance scenarios travel with the change to its review, rework, QA and approval (WP-ADR-028).
    ...(specTask ? { spec_task: specTask } : {}),
    // A delivery reaches its QA and its push approval, never a rework: a rework is a new change, delivered again once approved.
    ...(delivery && (type === 'qa' || type === 'approval') ? { delivery } : {}),
    id: newItemId(now),
    type,
    pool,
    project_id: parent.projectId,
    risk: parent.risk,
    priority: 'P1',
    // One follow-up of each kind per parent: a retried handler cannot hand off twice.
    idempotency_key: `${parent.id}:${type}`,
    goal: parent.envelope.goal,
    inputs: [{ kind: 'work_item', id: parent.id }],
    scope: parent.envelope.scope,
    requires: [],
    deliverable: { kind: 'verdict' },
    budget: parent.envelope.budget,
    parent_id: parent.id,
    ...fields,
  };
}

export function reviewItem(parent: WorkItem, subject: Subject, now: Date): WorkItemEnvelope {
  return child(parent, now, 'review', 'review', {
    inputs: [{ kind: 'commit', ...subject }],
    requires: ['provider:anthropic', 'git'],
    subject,
    checks: parent.envelope.checks,
  });
}

export function reworkItem(parent: WorkItem, findings: string[], from: { baseRef: string; baseSha: string }, now: Date, contract: string[] = []): WorkItemEnvelope {
  const merged = [...new Set([...contractOf(parent), ...contract])];
  return child(parent, now, 'rework', 'dev', {
    ...(merged.length > 0 ? { contract: merged } : {}),
    inputs: [{ kind: 'commit', sha: from.baseRef }],
    requires: ['provider:anthropic', 'git'],
    deliverable: { kind: 'patch' },
    checks: parent.envelope.checks,
    base_ref: from.baseRef,
    base_sha: from.baseSha,
    // Literal findings, never "see what the reviewer said" (AmbienteErpIA handoff rule).
    prior_findings: findings,
  });
}

/** What a QA worker needs: git for the suite, and Docker only when the harness deploys the environment itself (WP-ADR-040). */
export function qaRequirements(project: Project): string[] {
  return project.profile.qa?.environment.manual ? ['git'] : ['docker', 'git'];
}

export function qaItem(parent: WorkItem, project: Project, subject: Subject, now: Date): WorkItemEnvelope {
  const qa = project.profile.qa!;
  return child(parent, now, 'qa', 'qa', {
    inputs: [{ kind: 'commit', ...subject }],
    requires: qaRequirements(project),
    resource_id: qa.environment.resourceId,
    subject,
    // QA does not run them, but a QA failure hands them to its rework, which cannot be admitted without checks.
    checks: parent.envelope.checks,
  });
}

/** Delivery of an approved change of a project whose base branch mirrors a team's branch (WP-ADR-032). */
export function deliveryItem(approval: WorkItem, request: DeliveryRequest, now: Date): WorkItemEnvelope {
  const id = newItemId(now);
  return child(approval, now, 'delivery', 'delivery', {
    id,
    // A delivery on a newer base supersedes what is pending of the one before, its push approval included.
    change: newChange(`delivery:${approval.id}`, id, now),
    // Once per approved change and base: a newer base allows another delivery of the same change.
    idempotency_key: `${approval.id}:delivery:${request.queued_on}`,
    inputs: [{ kind: 'approval', id: approval.id, commit: request.commit }],
    requires: ['git'],
    deliverable: { kind: 'delivery' },
    delivers: request,
  });
}

// Suite rework (WP-ADR-041, matrix 7.3): a QA blocked only by its suite or its data gets the suite
// fixed in a branch of the suite repository, retested on the same commit of the change, and approved
// by the person on its own before the project pins it.

/** A failed or blocked QA test that is the suite's fault, as the Lead (or the suite itself) put it. */
export interface SuiteFailure {
  test: string;
  cause: 'data' | 'automation';
  reason: string;
  message: string;
}

/** What a suite rework fixes (envelope.fixes_suite). */
export interface SuiteFix {
  /** The QA item that was blocked. */
  qa_item: string;
  /** The goal of the change under test, for the QA that runs again and the approvals after it. */
  goal: string;
  suite_repo: string;
  /** The pinned version the fix starts from. */
  from_ref: string;
  /** Where the agent may write, relative to the suite repository. */
  allow: string[];
  failures: SuiteFailure[];
}

export function suiteFixOf(item: Pick<WorkItem, 'envelope'>): SuiteFix | null {
  return (item.envelope.fixes_suite as SuiteFix | undefined) ?? null;
}

/** A QA run on a proposed version of the suite, not the pinned one (envelope.suite_override). */
export interface SuiteOverride {
  ref: string;
  /** The proposed version as a subject: what the person approves. */
  subject: Subject;
  fix_item: string;
  from_ref: string;
}

export function suiteOverrideOf(item: Pick<WorkItem, 'envelope'>): SuiteOverride | null {
  return (item.envelope.suite_override as SuiteOverride | undefined) ?? null;
}

export function suiteFixItem(qa: WorkItem, fix: SuiteFix, now: Date): WorkItemEnvelope {
  return child(qa, now, 'rework', 'qa', {
    idempotency_key: `${qa.id}:rework:suite`,
    goal: `Fix the QA suite where it cannot judge the change: ${fix.failures.length} test(s) blamed on the suite or its data`,
    inputs: [{ kind: 'suite', repo: fix.suite_repo, ref: fix.from_ref }],
    requires: ['provider:anthropic', 'git'],
    deliverable: { kind: 'suite_patch' },
    subject: qa.envelope.subject,
    // Admission asks every rework for checks; the real check of a suite fix is running QA again.
    checks: qa.envelope.checks,
    fixes_suite: fix,
  });
}

/** QA of the same commit of the change, on the proposed version of the suite. */
export function suiteQaItem(fixItem: WorkItem, project: Project, override: SuiteOverride, now: Date): WorkItemEnvelope {
  const subject = fixItem.envelope.subject as Subject;
  return child(fixItem, now, 'qa', 'qa', {
    // The change's goal again: the approval of the change, at the end, inherits it from here.
    goal: suiteFixOf(fixItem)?.goal ?? fixItem.envelope.goal,
    inputs: [{ kind: 'commit', ...subject }, { kind: 'suite', repo: override.subject.repo, ref: override.ref }],
    requires: qaRequirements(project),
    resource_id: project.profile.qa!.environment.resourceId,
    subject,
    checks: fixItem.envelope.checks,
    suite_override: override,
  });
}

/** The person decides on the suite change alone; approving it pins it and asks about the change next. */
export function suiteApprovalItem(qa: WorkItem, override: SuiteOverride, note: string, now: Date): WorkItemEnvelope {
  return child(qa, now, 'approval', 'human', {
    // Its own key: the approval of the change, which comes after it, is the QA's plain approval.
    idempotency_key: `${qa.id}:approval:suite`,
    goal: `Pin the fixed QA suite for: ${qa.envelope.goal}`,
    inputs: [{ kind: 'commit', ...override.subject }],
    subject: override.subject,
    note,
    approves: 'suite',
    suite_override: override,
    // Never a push approval: approving a suite change pushes nothing.
    delivery: undefined,
    // The change this suite version let QA judge: its approval comes once the suite is approved.
    change_subject: qa.envelope.subject,
  });
}

/**
 * A person deploys `ask.commit` on the QA environment and reports it (WP-ADR-033). Pool ops: no worker
 * takes it; it waits in the operator's inbox. `id` is chosen by the caller, who names the package after it.
 */
export function deployRequestItem(qa: WorkItem, id: string, ask: DeploymentAsk, deployMinutes: number, now: Date): WorkItemEnvelope {
  const verb = ask.purpose === 'candidate' ? 'Deploy' : 'Restore';
  return child(qa, now, 'deploy_request', 'ops', {
    id,
    idempotency_key: `${qa.id}:deploy_request:${ask.purpose}`,
    goal: `${verb} ${ask.commit.slice(0, 12)} on ${ask.resource_id} and report it`,
    inputs: [{ kind: 'commit', sha: ask.commit, branch: ask.branch }],
    deliverable: { kind: 'deployment_evidence' },
    budget: { minutes_max: deployMinutes, on_exceed: 'escalate' },
    resource_id: ask.resource_id,
    deploys: ask,
    // A restore puts the environment back whatever happens to the change: nothing supersedes it (WP-ADR-038).
    ...(ask.purpose === 'restore' ? { change: undefined } : {}),
  });
}

export function approvalItem(parent: WorkItem, subject: Subject | null, note: string, now: Date): WorkItemEnvelope {
  return child(parent, now, 'approval', 'human', {
    inputs: subject ? [{ kind: 'commit', ...subject }] : [{ kind: 'work_item', id: parent.id }],
    subject,
    note,
  });
}

/** The draft of a ticket for the project's tracker, waiting for a person (WP-ADR-031): envelope.ticket. */
export interface TicketRef {
  /** Names the folder of the draft, which outlives the approvals that propose it. */
  id: string;
  dir: string;
  /** Hash of the draft's text and attachments as proposed: the approval covers exactly this. */
  draft_sha256: string;
  subject: string;
  priority: string;
  attachments: string[];
  /** Where the ticket would be created. */
  tracker: TrackerTarget;
  /** Names this proposal: a newer one with the same key supersedes it while it is pending. */
  key: string;
  /** The failed QA tests it reports; none for a finding a person wrote. */
  tests: string[];
  /** One per test, stable across QA runs: a test that has its ticket is not reported again. */
  test_keys: string[];
  qa_item: string | null;
}

export function ticketOf(item: Pick<WorkItem, 'envelope'>): TicketRef | null {
  return (item.envelope.ticket as TicketRef | undefined) ?? null;
}

/**
 * Creating a ticket is an A4 action: the person approves this draft, and only this text. A newer
 * proposal with the same key (a later QA run of the same branch, or the draft as the person edited
 * it) supersedes one still pending (WP-ADR-038). `parent` is the QA item the finding comes from, when
 * there is one.
 */
export function ticketApprovalItem(project: Project, parent: WorkItem | null, ticket: TicketRef, note: string, now: Date): WorkItemEnvelope {
  const id = newItemId(now);
  const fields: Partial<WorkItemEnvelope> = {
    id,
    // The same text proposed twice is the same proposal; an edited text is a new one.
    idempotency_key: `${project.id}:ticket:${ticket.key}:${ticket.draft_sha256}`,
    change: newChange(`ticket:${project.id}:${ticket.key}`, id, now),
    goal: `Register a product bug in ${ticket.tracker.kind}: ${ticket.subject}`,
    inputs: [{ kind: 'ticket_draft', dir: ticket.dir, sha256: ticket.draft_sha256 }],
    requires: [],
    deliverable: { kind: 'ticket' },
    subject: null,
    note,
    approves: 'ticket',
    ticket,
    // A ticket is not a change: it is never merged, delivered, nor a step of a specification.
    delivery: undefined,
    spec_task: undefined,
    contract: undefined,
    reopened: undefined,
  };
  if (parent) return child(parent, now, 'approval', 'human', fields);
  const dev = project.profile.dev;
  return {
    type: 'approval',
    pool: 'human',
    project_id: project.id,
    risk: dev.risk,
    priority: 'P1',
    scope: { allow: dev.scopeAllow, deny: dev.scopeDeny },
    budget: { minutes_max: 60, on_exceed: 'escalate' },
    ...fields,
  } as WorkItemEnvelope;
}

/** The draft of a knowledge base entry, waiting for a person (WP-ADR-050): envelope.knowledge. */
export interface KnowledgeRef {
  /** Names the folder of the draft, which outlives the approvals that propose it. */
  id: string;
  dir: string;
  /** Hash of the draft and of where it goes, as proposed: the approval covers exactly this. */
  draft_sha256: string;
  title: string;
  /** Where the entry would be recorded. */
  target: KnowledgeTarget;
  /** The name the entry takes in a folder of files; null for a base that names its own entries. */
  filename: string | null;
  /** Names this proposal: a newer one with the same key supersedes it while it is pending. */
  key: string;
  /** The approval of the change the entry describes. */
  source: string;
}

export function knowledgeOf(item: Pick<WorkItem, 'envelope'>): KnowledgeRef | null {
  return (item.envelope.knowledge as KnowledgeRef | undefined) ?? null;
}

/**
 * Writing to the team's knowledge base is an A4 action: the person approves this draft, and only this
 * text. A newer proposal with the same key (the draft as the person edited it) supersedes one still
 * pending (WP-ADR-038). `source` is the approval of the change the entry describes.
 */
export function knowledgeApprovalItem(source: WorkItem, knowledge: KnowledgeRef, note: string, now: Date): WorkItemEnvelope {
  const id = newItemId(now);
  return child(source, now, 'approval', 'human', {
    id,
    // The same text proposed twice is the same proposal; an edited text is a new one.
    idempotency_key: `${source.projectId}:knowledge:${knowledge.key}:${knowledge.draft_sha256}`,
    change: newChange(`knowledge:${source.projectId}:${knowledge.key}`, id, now),
    goal: `Register in the knowledge base (${describeTarget(knowledge.target)}): ${knowledge.title}`,
    inputs: [{ kind: 'knowledge_draft', dir: knowledge.dir, sha256: knowledge.draft_sha256 }],
    requires: [],
    deliverable: { kind: 'knowledge_entry' },
    subject: null,
    note,
    approves: 'knowledge',
    knowledge,
    // An entry is not a change: it is never merged, delivered, nor a step of a specification.
    delivery: undefined,
    spec_task: undefined,
    contract: undefined,
    reopened: undefined,
    knowledge_query: undefined,
  });
}

// Specifications (WP-ADR-028): spec -> approval -> dev item 1 -> ... -> approval -> dev item 2 -> ...

/** Where a new attempt at a specification starts: the last approved commit, or what the failed attempt started from. */
export interface SpecBase {
  ref: string | null;
  sha: string | null;
}

export interface SpecScenario {
  name: string;
  text: string;
}

const SPEC_RUN = { requires: ['provider:anthropic', 'git'], deliverable: { kind: 'spec' } };

/** Consecutive spec attempts up to this item since a person last decided: retries without a person stop at MAX_REWORK_CYCLES. */
export async function specAttempts(db: Queryable, itemId: string): Promise<number> {
  const { rows } = await db.query<{ type: string }>(
    `WITH RECURSIVE up AS (
       SELECT id, parent_id, type, 0 AS depth FROM work_items WHERE id = $1
       UNION ALL
       SELECT w.id, w.parent_id, w.type, up.depth + 1 FROM work_items w JOIN up ON w.id = up.parent_id
     ) SELECT type FROM up ORDER BY depth`,
    [itemId],
  );
  let attempts = 0;
  for (const row of rows) {
    if (row.type !== 'spec') break;
    attempts++;
  }
  return attempts;
}

/** Another attempt at a specification the harness rejected, with the literal findings. */
export function specRetryItem(parent: WorkItem, findings: string[], now: Date): WorkItemEnvelope {
  const e = parent.envelope;
  return child(parent, now, 'spec', 'spec', {
    ...SPEC_RUN,
    inputs: [{ kind: 'work_item', id: parent.id }],
    change: e.change,
    request: e.request,
    ...(typeof e.base_ref === 'string' ? { base_ref: e.base_ref } : {}),
    ...(typeof e.base_sha === 'string' ? { base_sha: e.base_sha } : {}),
    ...(e.previous_plan ? { previous_plan: e.previous_plan } : {}),
    // A person's request for changes still applies to the retry; the harness findings are replaced.
    ...(Array.isArray(e.revision_notes) ? { revision_notes: e.revision_notes } : {}),
    prior_findings: findings,
  });
}

/** The person decides on the specification, bound to its commit when there is one. */
export function specApprovalItem(
  parent: WorkItem,
  subject: Subject | null,
  note: string,
  fields: { plan: SpecPlan | null; scenarios: SpecScenario[]; raised: string[]; base: SpecBase },
  now: Date,
): WorkItemEnvelope {
  return child(parent, now, 'approval', 'human', {
    inputs: subject ? [{ kind: 'commit', ...subject }] : [{ kind: 'work_item', id: parent.id }],
    subject,
    note,
    approves: 'spec',
    change: parent.envelope.change,
    request: parent.envelope.request,
    plan: fields.plan,
    scenarios: fields.scenarios,
    raised: fields.raised,
    spec_base: fields.base,
  });
}

/** A person asked for changes to a specification: a new attempt from where it was, with their note. */
export function specRevisionItem(approval: WorkItem, note: string, now: Date): WorkItemEnvelope {
  const base = approval.envelope.spec_base as SpecBase | undefined;
  return child(approval, now, 'spec', 'spec', {
    ...SPEC_RUN,
    inputs: [{ kind: 'work_item', id: approval.id }],
    change: approval.envelope.change,
    request: approval.envelope.request,
    ...(base?.ref ? { base_ref: base.ref } : {}),
    ...(base?.sha ? { base_sha: base.sha } : {}),
    ...(approval.envelope.plan ? { previous_plan: approval.envelope.plan } : {}),
    revision_notes: [note],
  });
}

/**
 * Dev item `index` of an approved specification. It starts from `from`: the spec commit for the first
 * item, the approved commit of the previous item for the next ones. Never writes the specification.
 */
export function specTaskItem(approval: WorkItem, project: Project, index: number, from: string, now: Date): WorkItemEnvelope {
  const plan = approval.envelope.plan as SpecPlan;
  const planned = plan.items[index]!;
  const subject = approval.envelope.subject as Subject;
  const change = String(approval.envelope.change);
  const scenarios = (approval.envelope.scenarios as SpecScenario[]).filter((s) => planned.scenarios.includes(s.name));
  const dev = project.profile.dev;
  const knowledgeQuery = knowledgeQueryOf(approval);
  return {
    ...(knowledgeQuery ? { knowledge_query: knowledgeQuery } : {}),
    id: newItemId(now),
    type: 'dev',
    pool: 'dev',
    project_id: project.id,
    risk: planned.risk,
    priority: 'P1',
    idempotency_key: `${approval.id}:item:${index + 1}`,
    goal: planned.goal,
    inputs: [{ kind: 'spec', ref: change, commit: subject.commit, sha256: subject.diff_sha256 }],
    // The closed zones of the profile stay closed, and the approved specification is not the item's to change.
    scope: { allow: planned.allow, deny: [...dev.scopeDeny, 'openspec/**'] },
    requires: ['provider:anthropic', 'git'],
    deliverable: { kind: 'patch' },
    budget: { minutes_max: dev.timeoutMinutes, on_exceed: 'abort', usd_max: dev.budgetUsd },
    checks: dev.checks,
    parent_id: approval.id,
    base_ref: from,
    spec_task: { approval_id: approval.id, change, index, total: plan.items.length, tasks: planned.tasks, scenarios } satisfies SpecTask,
  };
}

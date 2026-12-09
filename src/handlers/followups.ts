// Handoffs between pools (WORK-POOL-AGENT.md section 8): every arrow of the circuit is a new work
// item with parent_id, never a conversation.
import crypto from 'node:crypto';
import type { Queryable } from '../db/pool.ts';
import type { Project } from '../projects.ts';
import type { WorkItem, WorkItemEnvelope } from '../queue.ts';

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

/** Rework items in the chain from the root down to this item (inclusive). */
export async function reworkCount(db: Queryable, itemId: string): Promise<number> {
  const { rows } = await db.query<{ n: number }>(
    `WITH RECURSIVE up AS (
       SELECT id, parent_id, type FROM work_items WHERE id = $1
       UNION ALL
       SELECT w.id, w.parent_id, w.type FROM work_items w JOIN up ON w.id = up.parent_id
     ) SELECT count(*) FILTER (WHERE type = 'rework')::int AS n FROM up`,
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

function child(parent: WorkItem, now: Date, type: WorkItemEnvelope['type'], pool: string, fields: Partial<WorkItemEnvelope>): WorkItemEnvelope {
  const contract = contractOf(parent);
  const reopened = reopenedOf(parent);
  return {
    ...(contract.length > 0 ? { contract } : {}),
    // Reopened baseline test files stay reopened down the chain, so reviewer and rework see them (WP-ADR-022).
    ...(reopened.length > 0 ? { reopened } : {}),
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

export function qaItem(parent: WorkItem, project: Project, subject: Subject, now: Date): WorkItemEnvelope {
  const qa = project.profile.qa!;
  return child(parent, now, 'qa', 'qa', {
    inputs: [{ kind: 'commit', ...subject }],
    requires: ['docker', 'git'],
    resource_id: qa.environment.resourceId,
    subject,
  });
}

export function approvalItem(parent: WorkItem, subject: Subject | null, note: string, now: Date): WorkItemEnvelope {
  return child(parent, now, 'approval', 'human', {
    inputs: subject ? [{ kind: 'commit', ...subject }] : [{ kind: 'work_item', id: parent.id }],
    subject,
    note,
  });
}

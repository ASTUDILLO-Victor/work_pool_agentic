// Retries of infrastructure failures (WORK-POOL-AGENT.md section 5.3, WP-ADR-037). A failure outside
// the change (the provider timed out or hit its usage limit, Docker or the database dropped, an
// unexpected error) is not the change's fault, and the next attempt may well pass. So the item waits
// and runs again, with a growing wait, up to MAX_ATTEMPTS attempts in all; then it closes as before,
// for a person. Only infrastructure failures: a failed check or review is the change's, and gets a rework.
import type { Queryable } from './db/pool.ts';
import { addSeconds, type Lease } from './leases.ts';
import { getProject } from './projects.ts';
import { scheduleRetry, type WorkItem } from './queue.ts';
import { actorOf, type HandlerContext } from './handlers/context.ts';
import type { DevJudgement } from './handlers/verdicts.ts';

export const MAX_ATTEMPTS = 3;

/** Minutes to wait after attempt 1 and after attempt 2. A usage limit resets in hours, not minutes. */
const DELAY_MINUTES = { default: [5, 20], usageLimit: [30, 90] } as const;

export function retryDelayMinutes(attempt: number, usageLimit = false): number {
  const delays = usageLimit ? DELAY_MINUTES.usageLimit : DELAY_MINUTES.default;
  return delays[Math.min(Math.max(attempt, 1), delays.length) - 1]!;
}

/**
 * Whether running an item again can help. Not for QA of an environment a person deploys: its next
 * attempt would need a new deployment request, and a person was already part of this one.
 */
export async function mayRetry(db: Queryable, item: WorkItem): Promise<boolean> {
  if (item.type !== 'qa') return true;
  const project = await getProject(db, item.projectId);
  return !project?.profile.qa?.environment.manual;
}

export type RetryDecision = { scheduled: true; at: Date } | { scheduled: false; judgement: DevJudgement };

/**
 * For an INFRA_FAILURE with attempts left: schedules the next attempt, and the caller stops there.
 * Otherwise returns the judgement to close the item with; after the last attempt it says so.
 */
export async function retryOrClose(ctx: HandlerContext, item: WorkItem, lease: Lease, judgement: DevJudgement, options: { usageLimit?: boolean } = {}): Promise<RetryDecision> {
  if (judgement.verdict !== 'INFRA_FAILURE') return { scheduled: false, judgement };
  if (item.attempts >= MAX_ATTEMPTS) {
    return { scheduled: false, judgement: { ...judgement, reasons: [...judgement.reasons, `no attempt left: this was attempt ${item.attempts} of ${MAX_ATTEMPTS}`] } };
  }
  const at = addSeconds(ctx.now(), retryDelayMinutes(item.attempts, options.usageLimit) * 60);
  await scheduleRetry(ctx.db, item.id, lease.fencingToken, at, judgement.reasons, ctx.now(), actorOf(ctx));
  ctx.log(`${item.id}: infrastructure failure on attempt ${item.attempts} of ${MAX_ATTEMPTS} (${judgement.reasons.join('; ')}); retry at ${at.toISOString().slice(11, 16)} UTC`);
  return { scheduled: true, at };
}

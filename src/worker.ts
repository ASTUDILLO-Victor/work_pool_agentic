// The worker: claims items from its pools and dispatches them by type (WORK-POOL-AGENT.md section 5).
// One instance per worker id, enforced with an advisory lock held for the whole run; because of that
// lock, any lease still held by this worker id belongs to a dead previous instance and is recovered.
import { setTimeout as sleep } from 'node:timers/promises';
import { claimNext, completeItem, recoverWorkItem, type WorkItem } from './queue.ts';
import { expireLeases, expireLeasesOfHolder, recoverLease, type Lease } from './leases.ts';
import { setResourceStatus } from './qa/resources.ts';
import { actorOf, type HandlerContext } from './handlers/context.ts';
import { handleDev } from './handlers/dev.ts';
import { handleQa } from './handlers/qa.ts';
import { handleReview } from './handlers/review.ts';

export const WORKER_CAPABILITIES = ['provider:anthropic', 'git', 'docker'];
export const WORKER_POOLS = ['dev', 'review', 'qa'];

type Handler = (ctx: HandlerContext, item: WorkItem, lease: Lease) => Promise<void>;
const HANDLERS: Partial<Record<WorkItem['type'], Handler>> = { dev: handleDev, rework: handleDev, review: handleReview, qa: handleQa };

export interface WorkerOptions {
  pools: string[];
  capabilities: string[];
  /** once: at most one item; until-idle: until nothing is eligible; forever: keep polling. */
  mode: 'once' | 'until-idle' | 'forever';
  pollMs: number;
  signal?: AbortSignal;
}

/** Recovers what a previous, dead instance of this worker left: its items go back to the queue and its environments to quarantine. */
export async function recoverOwnLeases(ctx: HandlerContext): Promise<string[]> {
  const actor = actorOf(ctx);
  const notes: string[] = [];
  for (const lease of await expireLeasesOfHolder(ctx.db, ctx.workerId, ctx.now(), actor)) {
    if (lease.kind === 'work') {
      const item = await recoverWorkItem(ctx.db, lease.leaseId, 'the previous instance of this worker ended', ctx.now(), 3, actor);
      notes.push(`recovered ${item.id}: back to ${item.status}`);
    } else {
      await recoverLease(ctx.db, lease.leaseId, 'the previous instance of this worker ended', ctx.now(), actor);
      // Nobody can say how the interrupted run left the environment: a person has to check it.
      await setResourceStatus(ctx.db, lease.targetId, 'QUARANTINED', ctx.now(), actor, { note: 'a QA run was interrupted when its worker ended; check the environment' });
      notes.push(`quarantined ${lease.targetId}: its QA run was interrupted`);
    }
  }
  return notes;
}

async function processItem(ctx: HandlerContext, item: WorkItem, lease: Lease): Promise<void> {
  const handler = HANDLERS[item.type];
  try {
    if (!handler) throw new Error(`no handler for ${item.type} items`);
    await handler(ctx, item, lease);
  } catch (error) {
    const message = (error as Error).message;
    ctx.log(`${item.id}: failed unexpectedly: ${message}`);
    try {
      await completeItem(ctx.db, item.id, lease.fencingToken, { status: 'failed', verdict: 'INFRA_FAILURE', details: { error: message } }, ctx.now(), actorOf(ctx));
    } catch {
      // The lease was lost or the item was already closed: nothing more to record from here.
    }
  }
}

export async function runWorker(ctx: HandlerContext, options: WorkerOptions): Promise<{ processed: number; recovered: string[] }> {
  const lockKey = `worker:${ctx.workerId}`;
  const lockClient = await ctx.db.connect();
  try {
    const { rows } = await lockClient.query<{ ok: boolean }>('SELECT pg_try_advisory_lock(hashtext($1)) AS ok', [lockKey]);
    if (!rows[0]?.ok) throw new Error(`Another instance of worker ${ctx.workerId} is running.`);

    const recovered = await recoverOwnLeases(ctx);
    for (const note of recovered) ctx.log(note);

    let processed = 0;
    while (!options.signal?.aborted) {
      await expireLeases(ctx.db, ctx.now(), actorOf(ctx));
      const claimed = await claimNext(ctx.db, { workerId: ctx.workerId, capabilities: options.capabilities, pools: options.pools, ttlSeconds: ctx.ttlSeconds, now: ctx.now() });
      if (!claimed) {
        if (options.mode !== 'forever') break;
        await sleep(options.pollMs, undefined, { signal: options.signal }).catch(() => undefined);
        continue;
      }
      ctx.log(`${claimed.item.id}: claimed ${claimed.item.type} (attempt ${claimed.item.attempts})`);
      await processItem(ctx, claimed.item, claimed.lease);
      processed++;
      if (options.mode === 'once') break;
    }
    return { processed, recovered };
  } finally {
    await lockClient.query('SELECT pg_advisory_unlock(hashtext($1))', [lockKey]).catch(() => undefined);
    lockClient.release();
  }
}

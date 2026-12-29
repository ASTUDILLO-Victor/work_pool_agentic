// The worker: claims items from its pools and dispatches them by type (WORK-POOL-AGENT.md section 5).
// One instance per worker id, enforced with an advisory lock held for the whole run; because of that
// lock, any lease still held by this worker id belongs to a dead previous instance and is recovered.
// In forever mode it is meant to run unattended (WP-ADR-026): it records that it is alive, stops when
// asked, survives errors outside an item and sends the notifications of the ledger (WP-ADR-027).
import os from 'node:os';
import { setTimeout as sleep } from 'node:timers/promises';
import { deliverPending, type Notifier } from './notify.ts';
import { claimNext, completeItem, releaseDueRetries, type WorkItem } from './queue.ts';
import { markStopped, registerWorker, setCapabilities, setCurrentItem, stopRequested, touchWorker } from './workers.ts';
import { expireLeases, expireLeasesOfHolder, type Lease } from './leases.ts';
import { expireDeploymentRequests } from './qa/deploy-manual.ts';
import { recoverExpiredLease } from './recovery.ts';
import { mayRetry, retryOrClose } from './retries.ts';
import { actorOf, type HandlerContext } from './handlers/context.ts';
import { handleDelivery } from './handlers/delivery.ts';
import { handleDev } from './handlers/dev.ts';
import { handleQa } from './handlers/qa.ts';
import { handleReview } from './handlers/review.ts';
import { handleSpec } from './handlers/spec.ts';
import { suiteFixOf } from './handlers/followups.ts';
import { handleSuiteFix } from './handlers/suite-fix.ts';
import { timed } from './timings.ts';

export const WORKER_CAPABILITIES = ['provider:anthropic', 'git', 'docker'];
export const WORKER_POOLS = ['spec', 'dev', 'review', 'qa', 'delivery'];

type Handler = (ctx: HandlerContext, item: WorkItem, lease: Lease) => Promise<void>;
// A rework fixes the change (pool dev) or, after a QA blocked on its suite, the suite (pool qa, WP-ADR-041).
const handleRework: Handler = (ctx, item, lease) => (suiteFixOf(item) ? handleSuiteFix(ctx, item, lease) : handleDev(ctx, item, lease));
const HANDLERS: Partial<Record<WorkItem['type'], Handler>> = { spec: handleSpec, dev: handleDev, rework: handleRework, review: handleReview, qa: handleQa, delivery: handleDelivery };

export interface WorkerOptions {
  pools: string[];
  /** What the worker claims items with: detected, possibly narrowed by a person (WP-ADR-040). */
  capabilities: string[];
  /** The versions behind them, kept in the registry. */
  versions?: Record<string, string>;
  /** Detects the capabilities again: the Docker service may start after the worker, a session may end. */
  redetect?: () => { capabilities: string[]; versions: Record<string, string> };
  /** How often `redetect` runs. Default 5 minutes. */
  redetectEveryMs?: number;
  /** once: at most one item; until-idle: until nothing is eligible; forever: keep polling. */
  mode: 'once' | 'until-idle' | 'forever';
  pollMs: number;
  signal?: AbortSignal;
  /** Notifications of the ledger are sent on every turn of the loop when present. */
  notifiers?: Notifier[];
  /** Longest wait between retries after an error outside an item, in forever mode. */
  maxBackoffMs?: number;
}

async function notify(ctx: HandlerContext, notifiers: Notifier[] | undefined): Promise<void> {
  if (!notifiers?.length) return;
  const { failures } = await deliverPending(ctx.db, notifiers, ctx.now());
  for (const failure of failures) ctx.log(`notification not delivered: ${failure}`);
}

/** Straight to the notifiers, not through the ledger: used when the database itself may be the problem. */
async function alert(ctx: HandlerContext, notifiers: Notifier[] | undefined, body: string): Promise<void> {
  for (const notifier of notifiers ?? []) {
    await notifier.send({ kind: 'worker', title: `Worker ${ctx.workerId} has a problem`, body }).catch(() => undefined);
  }
}

/** Recovers what a previous, dead instance of this worker left: its items go back to the queue and its environments to quarantine. */
export async function recoverOwnLeases(ctx: HandlerContext): Promise<string[]> {
  const actor = actorOf(ctx);
  const notes: string[] = [];
  // Nobody can say how an interrupted run left an environment: it goes to quarantine for a person to check.
  for (const lease of await expireLeasesOfHolder(ctx.db, ctx.workerId, ctx.now(), actor)) {
    notes.push(await recoverExpiredLease(ctx.db, lease, 'the previous instance of this worker ended', ctx.now(), actor));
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
      // An unexpected error is an infrastructure failure: tried again later, unless trying again cannot help (WP-ADR-037).
      const failure = { verdict: 'INFRA_FAILURE' as const, status: 'failed' as const, reasons: [`failed unexpectedly: ${message}`] };
      const decision = handler && (await mayRetry(ctx.db, item)) ? await retryOrClose(ctx, item, lease, failure) : { scheduled: false as const, judgement: failure };
      if (!decision.scheduled) {
        await completeItem(ctx.db, item.id, lease.fencingToken, { status: 'failed', verdict: 'INFRA_FAILURE', details: { error: message, reasons: decision.judgement.reasons } }, ctx.now(), actorOf(ctx));
      }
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

    let capabilities = [...options.capabilities];
    let detectedAt = ctx.now().getTime();
    await registerWorker(ctx.db, { workerId: ctx.workerId, host: os.hostname(), pid: process.pid, capabilities, versions: options.versions ?? {} }, ctx.now());
    // Alive even in the middle of a long item; a failed beat is harmless, the next one retries.
    const beat = setInterval(() => void touchWorker(ctx.db, ctx.workerId, ctx.now()).catch(() => undefined), ctx.heartbeatMs);

    try {
      const recovered = await recoverOwnLeases(ctx);
      for (const note of recovered) ctx.log(note);

      let processed = 0;
      let errorStreak = 0;
      while (!options.signal?.aborted) {
        try {
          if (await stopRequested(ctx.db, ctx.workerId)) {
            ctx.log('stop requested: stopping');
            break;
          }
          await expireLeases(ctx.db, ctx.now(), actorOf(ctx));
          for (const id of await releaseDueRetries(ctx.db, ctx.now(), actorOf(ctx))) ctx.log(`${id}: its retry is due: back in the queue`);
          for (const expired of await expireDeploymentRequests(ctx.db, ctx.now(), actorOf(ctx))) ctx.log(`${expired.id}: nobody claimed the deployment in time; its QA waits for you in ${expired.approvalId}`);
          await notify(ctx, options.notifiers);
          if (options.redetect && ctx.now().getTime() - detectedAt >= (options.redetectEveryMs ?? 5 * 60_000)) {
            detectedAt = ctx.now().getTime();
            const fresh = options.redetect();
            const gained = fresh.capabilities.filter((c) => !capabilities.includes(c));
            const lost = capabilities.filter((c) => !fresh.capabilities.includes(c));
            if (gained.length + lost.length > 0) ctx.log(`capabilities changed:${gained.length ? ` now has ${gained.join(', ')}` : ''}${lost.length ? ` lost ${lost.join(', ')}` : ''}`);
            capabilities = fresh.capabilities;
            await setCapabilities(ctx.db, ctx.workerId, capabilities, fresh.versions);
          }
          const claimed = await claimNext(ctx.db, { workerId: ctx.workerId, capabilities, pools: options.pools, ttlSeconds: ctx.ttlSeconds, now: ctx.now() });
          if (errorStreak > 0) ctx.log(`recovered after ${errorStreak} error(s)`);
          errorStreak = 0;
          if (!claimed) {
            if (options.mode !== 'forever') break;
            await sleep(options.pollMs, undefined, { signal: options.signal }).catch(() => undefined);
            continue;
          }
          ctx.log(`${claimed.item.id}: claimed ${claimed.item.type} (attempt ${claimed.item.attempts})`);
          await setCurrentItem(ctx.db, ctx.workerId, claimed.item.id, ctx.now());
          // The worker's whole turn on the item, however it ends: what QA.txt calls the total duration.
          await timed(ctx, claimed.item, 'total', () => processItem(ctx, claimed.item, claimed.lease));
          processed++;
          await setCurrentItem(ctx.db, ctx.workerId, null, ctx.now(), true);
          await notify(ctx, options.notifiers);
          if (options.mode === 'once') break;
        } catch (error) {
          // Outside an item (processItem handles its own): the database or the network. In forever
          // mode the worker waits and tries again instead of dying; the other modes stop as before.
          if (options.mode !== 'forever') throw error;
          errorStreak++;
          const message = (error as Error).message;
          ctx.log(`error outside an item (${errorStreak} in a row): ${message}`);
          if (errorStreak === 1) await alert(ctx, options.notifiers, message);
          const wait = Math.min(options.pollMs * 2 ** (errorStreak - 1), options.maxBackoffMs ?? 60_000);
          await sleep(wait, undefined, { signal: options.signal }).catch(() => undefined);
        }
      }
      return { processed, recovered };
    } finally {
      clearInterval(beat);
      await markStopped(ctx.db, ctx.workerId, ctx.now()).catch(() => undefined);
    }
  } finally {
    await lockClient.query('SELECT pg_advisory_unlock(hashtext($1))', [lockKey]).catch(() => undefined);
    lockClient.release();
  }
}

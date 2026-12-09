// What every handler needs, plus the pieces they share: heartbeats while working and running checks.
import fs from 'node:fs';
import path from 'node:path';
import type { Pool } from '../db/pool.ts';
import type { Actor } from '../events.ts';
import { heartbeat, type Lease } from '../leases.ts';
import { runProcess } from '../process.ts';
import type { Provider } from '../provider/types.ts';
import type { QaAdapters } from '../qa/adapters.ts';
import type { Check } from '../queue.ts';
import type { CheckResult } from './verdicts.ts';

export interface HandlerContext {
  db: Pool;
  provider: Provider;
  workerId: string;
  dataDir: string;
  model: string;
  ttlSeconds: number;
  heartbeatMs: number;
  now: () => Date;
  log: (message: string) => void;
  /** Deployment and suite adapters; required only by QA items. */
  qa?: QaAdapters;
}

export const actorOf = (ctx: HandlerContext): Actor => ({ kind: 'system', id: ctx.workerId });

export const commandLine = (check: Check): string => [check.command, ...check.args].join(' ');

/**
 * Keeps the given leases alive while `work` runs. If a heartbeat is rejected a lease is lost: the
 * result must not be recorded, so this throws after `work` ends.
 */
export async function withHeartbeat<T>(ctx: HandlerContext, leases: Lease | Lease[], work: () => Promise<T>): Promise<T> {
  const held = Array.isArray(leases) ? leases : [leases];
  let lost: Error | null = null;
  const timer = setInterval(() => {
    for (const lease of held) {
      heartbeat(ctx.db, lease.leaseId, lease.fencingToken, ctx.ttlSeconds, ctx.now()).catch((error: Error) => {
        lost ??= new Error(`The lease on ${lease.targetId} was lost while working: ${error.message}`);
      });
    }
  }, ctx.heartbeatMs);
  try {
    const result = await work();
    if (lost) throw lost;
    return result;
  } finally {
    clearInterval(timer);
  }
}

/**
 * Environment for check commands. A `node --test` started from inside another test runner inherits
 * NODE_TEST_CONTEXT, reports to that runner instead and exits 0 even when its tests fail; a check
 * must give the same answer wherever the harness runs.
 */
export function checkEnvironment(env: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const clean = { ...env };
  delete clean.NODE_TEST_CONTEXT;
  return clean;
}

/** The harness runs the item's checks itself; the agent's word about them is not enough (WP-ADR-016). */
export async function runChecks(cwd: string, checks: Check[], timeoutMs = 10 * 60_000): Promise<CheckResult[]> {
  const results: CheckResult[] = [];
  for (const check of checks) {
    const command = check.command === 'node' ? process.execPath : check.command;
    const result = await runProcess(command, check.args, { cwd, timeoutMs, env: checkEnvironment() });
    results.push({
      command: commandLine(check),
      exitCode: result.exitCode,
      passed: result.exitCode === 0 && !result.timedOut,
      timedOut: result.timedOut,
      outputTail: `${result.stdout}\n${result.stderr}`.trim().slice(-2000),
    });
  }
  return results;
}

export function workspaceDir(ctx: HandlerContext, itemId: string): string {
  return path.join(ctx.dataDir, 'workspaces', itemId);
}

export function runsDir(ctx: HandlerContext, itemId: string): string {
  const dir = path.join(ctx.dataDir, 'runs', itemId);
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

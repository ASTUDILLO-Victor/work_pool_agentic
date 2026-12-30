// What every handler needs, plus the pieces they share: heartbeats while working and running checks.
import fs from 'node:fs';
import path from 'node:path';
import type { Pool } from '../db/pool.ts';
import type { Actor } from '../events.ts';
import type { CodeHostFactory } from '../codehost.ts';
import type { KnowledgeFactory } from '../knowledge/consult.ts';
import { heartbeat, type Lease } from '../leases.ts';
import { runProcess } from '../process.ts';
import type { ProjectProfile, SetupCommand } from '../projects.ts';
import type { Provider } from '../provider/types.ts';
import type { QaAdapters } from '../qa/adapters.ts';
import type { Check } from '../queue.ts';
import { configuredSecretNames, redact, resolveSecrets, withoutSecretVariables } from '../secrets.ts';
import type { TrackerFactory } from '../tickets.ts';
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
  /** How the knowledge base of a project is reached (WP-ADR-050). Default: knowledgeFor. */
  knowledge?: KnowledgeFactory;
  /** How the code host of a project is reached (WP-ADR-052). Default: codeHostFor. */
  codeHosts?: CodeHostFactory;
  /** How the tracker of a project is asked whether a ticket is still open (WP-ADR-056). Default: trackerFor. */
  trackers?: TrackerFactory;
}

export const actorOf = (ctx: HandlerContext): Actor => ({ kind: 'system', id: ctx.workerId });

export const commandLine = (check: Check): string => [check.command, ...check.args].join(' ');

/**
 * What an agent may run from the item's checks: each command exactly, and the ones that accept paths
 * also followed by paths (WP-ADR-023). Claude Code rules and the guard get the same list.
 */
export function checkPermissions(checks: Check[]): { commands: string[]; pathCommands: string[]; allowedTools: string[] } {
  const commands = checks.map(commandLine);
  const pathCommands = checks.filter((check) => check.acceptsPaths).map(commandLine);
  const allowedTools = [
    'Read', 'Glob', 'Grep',
    ...commands.flatMap((c) => [`Bash(${c})`, `PowerShell(${c})`]),
    ...pathCommands.flatMap((c) => [`Bash(${c} *)`, `PowerShell(${c} *)`]),
  ];
  return { commands, pathCommands, allowedTools };
}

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
  const clean: NodeJS.ProcessEnv = {};
  // A secret reaches a command only when a setup step declares it: one set in the shell does not ride along.
  for (const [key, value] of Object.entries(withoutSecretVariables(env, configuredSecretNames(env)))) {
    // npm_* and INIT_CWD come from launching the harness with `npm run`: an inner `npm ci` inherited
    // its silent log level and settings, and failed with no output. Checks must not depend on that.
    if (key === 'NODE_TEST_CONTEXT' || key === 'INIT_CWD' || /^npm_/i.test(key)) continue;
    clean[key] = value;
  }
  return clean;
}

/**
 * Turns a check command into an executable and arguments that run without a shell. `node` is this
 * Node; `npm` is npm-cli.js run by this Node, because on Windows `npm` is a .cmd script that cannot
 * be spawned without a shell.
 */
export function resolveCommand(command: string, args: string[]): { file: string; args: string[] } {
  if (command === 'node') return { file: process.execPath, args };
  if (command === 'npm') {
    const dir = path.dirname(process.execPath);
    const candidates = [path.join(dir, 'node_modules', 'npm', 'bin', 'npm-cli.js'), path.join(dir, '..', 'lib', 'node_modules', 'npm', 'bin', 'npm-cli.js')];
    const cli = candidates.find((candidate) => fs.existsSync(candidate));
    if (!cli) throw new Error(`npm-cli.js not found next to ${process.execPath}.`);
    return { file: process.execPath, args: [cli, ...args] };
  }
  return { file: command, args };
}

/** Failing test ids of a Jest JSON report: "<file relative to cwd> > <full test name>". */
export function jestFailures(report: { testResults?: Array<{ name: string; status: string; assertionResults?: Array<{ status: string; fullName: string }> }> }, cwd: string): string[] {
  const failures: string[] = [];
  for (const suite of report.testResults ?? []) {
    const file = path.relative(cwd, suite.name).replace(/\\/g, '/');
    const failed = (suite.assertionResults ?? []).filter((a) => a.status === 'failed');
    for (const assertion of failed) failures.push(`${file} > ${assertion.fullName}`);
    if (suite.status === 'failed' && failed.length === 0) failures.push(`${file} > (the suite failed to run)`);
  }
  return [...new Set(failures)].sort();
}

/** The harness runs the item's checks itself; the agent's word about them is not enough (WP-ADR-016). */
export async function runChecks(cwd: string, checks: Check[], timeoutMs = 10 * 60_000, reportDir = cwd): Promise<CheckResult[]> {
  const results: CheckResult[] = [];
  for (const [index, check] of checks.entries()) {
    const extra: string[] = [];
    const report = path.join(reportDir, `check-${index}-${Date.now()}.json`);
    if (check.kind === 'jest-baseline') extra.push('--json', `--outputFile=${report}`);
    const { file, args } = resolveCommand(check.command, [...check.args, ...extra]);
    const result = await runProcess(file, args, { cwd, timeoutMs, env: checkEnvironment() });
    const output = `${result.stdout}\n${result.stderr}`.trim();

    if (check.kind === 'jest-baseline') {
      const parsed = fs.existsSync(report) ? (JSON.parse(fs.readFileSync(report, 'utf8')) as { numTotalTests?: number }) : null;
      fs.rmSync(report, { force: true });
      const failures = parsed ? jestFailures(parsed as Parameters<typeof jestFailures>[0], cwd) : [];
      const known = new Set(check.baseline ?? []);
      const fresh = failures.filter((failure) => !known.has(failure));
      const ran = Boolean(parsed && (parsed.numTotalTests ?? 0) > 0);
      results.push({
        command: commandLine(check),
        exitCode: result.exitCode,
        passed: ran && !result.timedOut && fresh.length === 0,
        timedOut: result.timedOut,
        outputTail: ran
          ? `${failures.length} failing test(s), ${failures.length - fresh.length} of them already failing on the base branch.${fresh.length ? `\nNew failures:\n${fresh.join('\n')}` : ''}\n${output.slice(-1500)}`
          : `The suite did not produce a report.\n${output.slice(-2000)}`,
      });
      continue;
    }
    results.push({
      command: commandLine(check),
      exitCode: result.exitCode,
      passed: result.exitCode === 0 && !result.timedOut,
      timedOut: result.timedOut,
      outputTail: output.slice(-2000),
    });
  }
  return results;
}

/**
 * Runs the project's setup commands in a fresh worktree (for example `npm ci`). Secrets reach only the
 * command that declares them, and are redacted from any output kept. `${HARNESS_DATA_DIR}` in an
 * argument becomes the data directory.
 */
export async function runSetup(setup: SetupCommand[], cwd: string, dataDir: string): Promise<void> {
  for (const step of setup) {
    const secrets = resolveSecrets(step.secrets ?? []);
    const args = step.args.map((arg) => arg.split('${HARNESS_DATA_DIR}').join(dataDir));
    const { file, args: finalArgs } = resolveCommand(step.command, args);
    const result = await runProcess(file, finalArgs, { cwd, timeoutMs: (step.timeoutMinutes ?? 15) * 60_000, env: { ...checkEnvironment(), ...secrets } });
    if (result.exitCode !== 0 || result.timedOut) {
      const output = redact(`${result.stdout}\n${result.stderr}`.trim().slice(-1500), secrets);
      throw new Error(`Setup "${commandLine(step)}" failed${result.timedOut ? ' (timed out)' : ` with exit code ${result.exitCode}`}: ${output}`);
    }
  }
}

const MAX_CONTEXT_FILE_CHARS = 20_000;

/** The project context for the system prompt: the profile text plus the listed repository files. */
export function projectContext(profile: ProjectProfile, root: string): string {
  const parts = [profile.context];
  for (const name of profile.contextFiles ?? []) {
    const file = path.join(root, name);
    if (!fs.existsSync(file)) continue;
    const text = fs.readFileSync(file, 'utf8');
    parts.push(`\n## ${name} (from the repository)\n${text.length > MAX_CONTEXT_FILE_CHARS ? `${text.slice(0, MAX_CONTEXT_FILE_CHARS)}\n[truncated]` : text}`);
  }
  return parts.join('\n');
}

export function workspaceDir(ctx: HandlerContext, itemId: string): string {
  return path.join(ctx.dataDir, 'workspaces', itemId);
}

export function runsDir(ctx: HandlerContext, itemId: string): string {
  const dir = path.join(ctx.dataDir, 'runs', itemId);
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

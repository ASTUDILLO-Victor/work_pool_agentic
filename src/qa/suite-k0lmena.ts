// Suite adapter for k0lmena (WORK-POOL-AGENT.md section 5.4, WP-ADR-029). The suite repository
// carries k0lmena as `k0lmenia init` leaves it (herramientas/k0lmena), with its features and steps,
// pinned at a commit. The harness runs the Cucumber CLI of that copy with the profile the QA profile
// names, and adds a `message` formatter: the Cucumber JSON keeps only the last attempt of a retried
// scenario (json_formatter.js of Cucumber 13.3.0), so a pass on retry would look like a clean pass.
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { addWorktree, removeWorktree } from '../git.ts';
import { checkEnvironment, resolveCommand } from '../handlers/context.ts';
import { runProcess } from '../process.ts';
import { DEFAULT_EVIDENCE, DEFAULT_SUITE_MINUTES, evidenceEnvironment, type EvidenceSettings, type FailedTest, type SuiteAdapter, type SuiteProfile, type SuiteResult, type SuiteRunOptions, type TestOutcome } from './adapters.ts';

export const DEFAULT_K0LMENA_DIR = 'herramientas/k0lmena';
const MESSAGES = '.harness/cucumber-messages.ndjson';
const INSTALLED = '.harness-installed';
const CUCUMBER_BIN = ['@cucumber', 'cucumber', 'bin', 'cucumber.js'];
const PLAYWRIGHT_CLI = ['playwright-core', 'cli.js'];
const BROWSER_TIMEOUT_MS = 15 * 60_000;

// Cucumber's order, from best to worst (getWorstTestStepResult of @cucumber/messages), except that
// UNKNOWN goes last: a step whose result is not known fails closed.
const SEVERITY = ['PASSED', 'SKIPPED', 'PENDING', 'UNDEFINED', 'AMBIGUOUS', 'FAILED', 'UNKNOWN'];
const BLOCKING = new Set(['PENDING', 'UNDEFINED', 'AMBIGUOUS']);

interface StepResult {
  status: string;
  message?: string;
  exception?: { message?: string };
}

interface Attempt {
  testCaseId: string;
  attempt: number;
  finished: boolean;
  status: string;
  /** The step that decided the status, when it is not PASSED. */
  step?: string;
  result?: StepResult;
}

const stripAnsi = (text: string): string => text.replace(/\u001b\[[0-9;]*m/g, '');

function describe(step: string, result: StepResult | undefined, status: string): string {
  if (status === 'UNDEFINED') return `undefined step: ${step}`;
  if (status === 'PENDING') return `pending step: ${step}`;
  const raw = stripAnsi(result?.exception?.message ?? result?.message ?? status.toLowerCase());
  // Stack frames say nothing about the product and carry local paths; "Expected" and "Received" come
  // after a blank line in Playwright's expect messages, so a few lines are kept, not just the first.
  const lines = raw
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line && !line.startsWith('at '))
    .slice(0, 6);
  return `${step}: ${lines.join(' ').replace(/^Error: /, '').slice(0, 500)}`;
}

export type CucumberCounts = Pick<SuiteResult, 'total' | 'passed' | 'failed' | 'skipped' | 'failures' | 'blocked' | 'flaky' | 'tests'>;

/**
 * Reads a Cucumber message stream (NDJSON). Each scenario counts once, by its last attempt; one that
 * passed after a failed attempt is flaky. Undefined, ambiguous and pending steps block the scenario:
 * the suite cannot check it as written, which says nothing about the product.
 */
export function parseCucumberMessages(ndjson: string): CucumberCounts {
  const pickles = new Map<string, { name: string; steps: Map<string, string>; tags: string[] }>();
  const testSteps = new Map<string, string>();
  const testCasePickle = new Map<string, string>();
  const attempts = new Map<string, Attempt>();

  for (const line of ndjson.split(/\r?\n/)) {
    if (!line.trim()) continue;
    let message: Record<string, any>;
    try {
      message = JSON.parse(line);
    } catch {
      continue; // A stream cut by a timeout ends with a partial line.
    }
    if (message.pickle) {
      const steps = new Map<string, string>((message.pickle.steps ?? []).map((step: { id: string; text: string }) => [step.id, step.text]));
      const tags = (message.pickle.tags ?? []).map((tag: { name: string }) => tag.name).filter((name: unknown): name is string => typeof name === 'string');
      pickles.set(message.pickle.id, { name: message.pickle.name, steps, tags });
    } else if (message.testCase) {
      const { id, pickleId } = message.testCase;
      testCasePickle.set(id, pickleId);
      const stepTexts = pickles.get(pickleId)?.steps;
      for (const step of message.testCase.testSteps ?? []) {
        testSteps.set(step.id, step.hookId ? 'a hook' : `step "${stepTexts?.get(step.pickleStepId) ?? step.pickleStepId}"`);
      }
    } else if (message.testCaseStarted) {
      const { id, testCaseId, attempt } = message.testCaseStarted;
      attempts.set(id, { testCaseId, attempt: attempt ?? 0, finished: false, status: 'PASSED' });
    } else if (message.testStepFinished) {
      const { testCaseStartedId, testStepId, testStepResult } = message.testStepFinished;
      const current = attempts.get(testCaseStartedId);
      if (current && SEVERITY.indexOf(testStepResult.status) > SEVERITY.indexOf(current.status)) {
        current.status = testStepResult.status;
        current.step = testSteps.get(testStepId) ?? 'a step';
        current.result = testStepResult;
      }
    } else if (message.testCaseFinished) {
      const current = attempts.get(message.testCaseFinished.testCaseStartedId);
      if (current) current.finished = true;
    }
  }

  const byCase = new Map<string, Attempt[]>();
  for (const attempt of attempts.values()) byCase.set(attempt.testCaseId, [...(byCase.get(attempt.testCaseId) ?? []), attempt]);

  // Scenario outlines give several scenarios the same name: number them so each one is identifiable.
  const nameOf = (testCaseId: string) => pickles.get(testCasePickle.get(testCaseId) ?? '')?.name ?? testCaseId;
  const nameCount = new Map<string, number>();
  for (const testCaseId of byCase.keys()) nameCount.set(nameOf(testCaseId), (nameCount.get(nameOf(testCaseId)) ?? 0) + 1);
  const seen = new Map<string, number>();
  const label = (testCaseId: string) => {
    const name = nameOf(testCaseId);
    if ((nameCount.get(name) ?? 0) < 2) return name;
    const index = (seen.get(name) ?? 0) + 1;
    seen.set(name, index);
    return `${name} (example ${index})`;
  };

  const failures: FailedTest[] = [];
  const blocked: FailedTest[] = [];
  const flaky: string[] = [];
  const tests: TestOutcome[] = [];
  let skipped = 0;
  for (const [testCaseId, caseAttempts] of byCase) {
    const name = label(testCaseId);
    const tags = pickles.get(testCasePickle.get(testCaseId) ?? '')?.tags ?? [];
    const ended = (outcome: TestOutcome['outcome'], retried = false): void => {
      tests.push({ name, outcome, ...(retried ? { flaky: true } : {}), ...(tags.length > 0 ? { tags } : {}) });
    };
    caseAttempts.sort((a, b) => a.attempt - b.attempt);
    const last = caseAttempts[caseAttempts.length - 1]!;
    if (!last.finished) {
      failures.push({ name, message: 'the scenario did not finish' });
      ended('failed');
    } else if (last.status === 'PASSED') {
      const failedBefore = caseAttempts.slice(0, -1).find((attempt) => attempt.status !== 'PASSED');
      if (failedBefore) flaky.push(`${name} (attempt ${failedBefore.attempt + 1} failed at ${describe(failedBefore.step ?? 'a step', failedBefore.result, failedBefore.status)})`);
      ended('passed', Boolean(failedBefore));
    } else if (last.status === 'SKIPPED') {
      skipped++;
      ended('skipped');
    } else if (BLOCKING.has(last.status)) {
      blocked.push({ name, message: describe(last.step ?? 'a step', last.result, last.status) });
      ended('blocked');
    } else {
      failures.push({ name, message: describe(last.step ?? 'a step', last.result, last.status) });
      ended('failed');
    }
  }

  const total = byCase.size;
  return { total, passed: total - failures.length - blocked.length - skipped, failed: failures.length, skipped, failures, blocked, flaky, tests };
}

/** Every variable the pinned engine reads, found in its own source (node_modules aside). */
export function variablesRead(engine: string): Set<string> {
  const names = new Set<string>();
  const visit = (dir: string) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      if (entry.name === 'node_modules' || entry.name.startsWith('.')) continue;
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) visit(full);
      else if (/\.(c|m)?[jt]s$/.test(entry.name)) {
        for (const match of fs.readFileSync(full, 'utf8').matchAll(/process\.env(?:\.([A-Za-z_]\w*)|\[['"]([A-Za-z_]\w*)['"]\])/g)) names.add((match[1] ?? match[2])!);
      }
    }
  };
  visit(engine);
  return names;
}

/**
 * The run depends on the pinned suite and the QA profile only. Whatever the engine reads is dropped
 * from the worker's environment (a TAGS left in a terminal once ran the wrong scenario for the team);
 * what the harness does not set comes from the suite's own .env, which k0lmena loads.
 */
export function k0lmenaEnvironment(engine: string, repoRoot: string, suite: Extract<SuiteProfile, { kind: 'k0lmena' }>, appUrl: string, run: Record<string, string> = {}, capture: Pick<SuiteRunOptions, 'artifactsDir' | 'evidence'> = {}): NodeJS.ProcessEnv {
  const env = checkEnvironment();
  for (const name of [...variablesRead(engine), 'CLAUDE_PLUGIN_ROOT', 'K0LMENIA_CODIGO']) delete env[name];
  const evidence = { ...DEFAULT_EVIDENCE, ...capture.evidence };
  return {
    ...env,
    // What the harness says of this run, such as the name of its data space; never over what it sets below.
    ...run,
    ...evidenceEnvironment(capture.evidence, capture.artifactsDir),
    K0LMENIA_PROYECTO: repoRoot,
    // The web steps read BASEURL and the API steps API_BASEURL: both point at the environment under test.
    APP_URL: appUrl,
    BASEURL: appUrl,
    API_BASEURL: appUrl,
    TAGS: suite.tags ?? '',
    BROWSER: suite.browser ?? 'chromium',
    // The Chrome or the Edge of the worker instead of the browser the engine downloads.
    ...(suite.channel ? { NAVEGADOR_CANAL: suite.channel } : {}),
    // A worker has no desktop to show a browser on.
    HEADLESS: 'true',
    // What the browser run keeps, in the engine's own names, and where: the folder the harness collects (WP-ADR-057).
    ...(capture.artifactsDir ? { REPORT_DIR: capture.artifactsDir } : {}),
    TRACE: evidence.traces,
    VIDEO: evidence.videos,
    EVIDENCE: evidence.screenshots ? 'captura' : 'off',
    PARALLEL: '0',
    CI: '1',
    FORCE_COLOR: '0',
  };
}

/** A suite that drives a browser says so: with the browser it wants, or with the installed one to use. */
export const drivesBrowser = (suite: Extract<SuiteProfile, { kind: 'k0lmena' }>): boolean => suite.browser !== undefined || suite.channel !== undefined;

/**
 * What the engine's own Playwright has to install for the run. With a channel the browser is the one
 * of the worker, and only the recorder of videos is fetched, when videos are kept. Never the channel
 * itself: installing Chrome or Edge is a change to the machine, not to the harness.
 */
export function browserInstallTargets(suite: Extract<SuiteProfile, { kind: 'k0lmena' }>, evidence: EvidenceSettings | undefined): string[] {
  if (!drivesBrowser(suite)) return [];
  if (suite.channel) return ({ ...DEFAULT_EVIDENCE, ...evidence }).videos === 'off' ? [] : ['ffmpeg'];
  return [suite.browser ?? 'chromium'];
}

/** The line of a run's output that says the browser never started; null when it did. */
export function browserStartProblem(output: string): string | null {
  const line = stripAnsi(output).split(/\r?\n/).find((entry) => /browserType\.launch|Executable doesn't exist|Failed to launch|is not found at|distribution '(chrome|msedge)' is not found/i.test(entry));
  return line ? line.trim().slice(0, 300) : null;
}

/**
 * What the Cucumber CLI of the suite is run with. The message stream is added to whatever the profile
 * formats; a number of retries given by the QA profile replaces the one of the suite's own cucumber.js,
 * since a value on the command line wins over a profile.
 */
export function cucumberArguments(cli: string, suite: Extract<SuiteProfile, { kind: 'k0lmena' }>): string[] {
  return [cli, '--profile', suite.profile, '--format', `message:${MESSAGES}`, ...(suite.retries !== undefined ? ['--retry', String(suite.retries)] : [])];
}

const tail = (text: string, lines = 15) => text.trim().split(/\r?\n/).slice(-lines).join('\n');

export class K0lmenaSuiteAdapter implements SuiteAdapter {
  readonly name = 'k0lmena';
  private readonly cacheDir: string;
  private readonly timeoutMs: number;

  /** `cacheDir` keeps one installation of the engine's dependencies per lockfile, platform and Node major version. */
  constructor(cacheDir: string, timeoutMs = DEFAULT_SUITE_MINUTES.k0lmena * 60_000) {
    this.cacheDir = cacheDir;
    this.timeoutMs = timeoutMs;
  }

  async run(suite: SuiteProfile, appUrl: string, workDir: string, options: SuiteRunOptions = {}): Promise<SuiteResult> {
    if (suite.kind !== 'k0lmena') throw new Error(`The k0lmena adapter cannot run a ${suite.kind} suite.`);
    removeWorktree(suite.repo, workDir);
    addWorktree(suite.repo, workDir, { from: suite.ref });
    const engine = path.join(workDir, suite.dir ?? DEFAULT_K0LMENA_DIR);
    const link = path.join(engine, 'node_modules');
    const empty = (setupError: string, output = ''): SuiteResult => ({ exitCode: null, total: 0, passed: 0, failed: 0, skipped: 0, failures: [], reports: [], output, durationMs: 0, setupError });
    try {
      const installed = await this.dependencies(engine);
      if ('error' in installed) return empty(installed.error, installed.output);
      // A junction, not a copy: the installation is hundreds of megabytes. It is unlinked before the
      // worktree goes, because `git worktree remove` leaves it behind (it never follows it).
      const browser = await this.browser(installed.modules, suite, options.evidence);
      if (browser) return empty(browser.error, browser.output);
      fs.symlinkSync(installed.modules, link, 'junction');
      fs.mkdirSync(path.join(engine, path.dirname(MESSAGES)), { recursive: true });
      const cli = path.join(link, ...CUCUMBER_BIN);
      const result = await runProcess(process.execPath, cucumberArguments(cli, suite), {
        cwd: engine,
        // What the project gives its scenarios; the adapter's own limit when it says nothing (WP-ADR-059).
        timeoutMs: suite.timeoutMinutes !== undefined ? suite.timeoutMinutes * 60_000 : this.timeoutMs,
        env: k0lmenaEnvironment(engine, workDir, suite, appUrl, options.env, options),
      });
      const messagesPath = path.join(engine, MESSAGES);
      const messages = fs.existsSync(messagesPath) ? fs.readFileSync(messagesPath, 'utf8') : '';
      const output = `${result.stdout}\n${result.stderr}`.trim();
      const counts = parseCucumberMessages(messages);
      // A browser that never started ran no scenario: nothing was tested, and nothing is wrong with the suite.
      const neverStarted = drivesBrowser(suite) && counts.passed === 0 ? browserStartProblem(output) : null;
      if (neverStarted) return empty(`the browser could not be started: ${neverStarted}`, tail(output));
      return {
        exitCode: result.timedOut ? null : result.exitCode,
        ...counts,
        reports: [{ name: 'cucumber-messages.ndjson', kind: 'cucumber-messages', content: messages }],
        output,
        durationMs: result.durationMs,
      };
    } finally {
      if (isLink(link)) fs.unlinkSync(link);
      removeWorktree(suite.repo, workDir);
    }
  }

  /**
   * Makes sure the browser of a suite that drives one is on this worker, with the engine's own
   * Playwright: the build each version of it expects is a different one. It is asked every run, and
   * answers at once when the browser is there. Returns why the suite cannot run, or null.
   */
  private async browser(modules: string, suite: Extract<SuiteProfile, { kind: 'k0lmena' }>, evidence: EvidenceSettings | undefined): Promise<{ error: string; output: string } | null> {
    const targets = browserInstallTargets(suite, evidence);
    if (targets.length === 0) return null;
    const cli = path.join(modules, ...PLAYWRIGHT_CLI);
    if (!fs.existsSync(cli)) return { error: 'the suite drives a browser, but its engine does not depend on Playwright', output: '' };
    // Playwright's installer also removes the browsers no installation it knows of uses any more. Those
    // belong to the machine and to whoever else uses Playwright on it: the harness only adds.
    const env = { ...checkEnvironment(), PLAYWRIGHT_SKIP_BROWSER_GC: '1' };
    const result = await runProcess(process.execPath, [cli, 'install', '--no-progress', ...targets], { cwd: path.dirname(modules), timeoutMs: BROWSER_TIMEOUT_MS, env });
    if (result.exitCode === 0 && !result.timedOut) return null;
    const hint = suite.channel ? '' : ' (a suite can use the Chrome or the Edge of the worker instead: "channel" in its profile)';
    return { error: `${targets.join(' and ')} could not be installed for the suite: the installer ${result.timedOut ? 'timed out' : `exited with ${result.exitCode}`}${hint}`, output: tail(`${result.stdout}\n${result.stderr}`) };
  }

  private async dependencies(engine: string): Promise<{ modules: string } | { error: string; output: string }> {
    const lockfile = path.join(engine, 'package-lock.json');
    if (!fs.existsSync(lockfile)) return { error: `the suite has no ${path.basename(engine)}/package-lock.json, so its dependencies cannot be pinned`, output: '' };
    const platform = `${process.platform}-${process.arch}-node${process.versions.node.split('.')[0]}`;
    const key = crypto.createHash('sha256').update(fs.readFileSync(lockfile)).update(platform).digest('hex').slice(0, 16);
    const target = path.join(this.cacheDir, key);
    const modules = path.join(target, 'node_modules');
    // The marker alone is not enough: a copy of the cache without node_modules would still carry it.
    const complete = () => fs.existsSync(path.join(target, INSTALLED)) && fs.existsSync(path.join(modules, ...CUCUMBER_BIN));
    if (complete()) return { modules };

    // One installation per lockfile, even with several workers: the others wait for it. An installation
    // in use is never replaced, because only the lock holder writes the target, and only when it is incomplete.
    fs.mkdirSync(this.cacheDir, { recursive: true });
    const lock = await acquireInstallLock(`${target}.lock`, complete);
    if (lock === 'installed') return { modules };
    if (lock === 'timeout') return { error: 'another worker has been installing the k0lmena engine for too long', output: '' };
    try {
      if (complete()) return { modules };
      // Installed aside and renamed when complete, so a half installation is never used.
      const staging = `${target}.installing-${process.pid}`;
      fs.rmSync(staging, { recursive: true, force: true });
      fs.mkdirSync(staging, { recursive: true });
      for (const file of ['package.json', 'package-lock.json']) fs.copyFileSync(path.join(engine, file), path.join(staging, file));
      const { file, args } = resolveCommand('npm', ['ci', '--no-audit', '--no-fund']);
      // Browsers are a capability of the worker (section 5), not something each install downloads.
      const result = await runProcess(file, args, { cwd: staging, timeoutMs: INSTALL_TIMEOUT_MS, env: { ...checkEnvironment(), PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD: '1' } });
      if (result.exitCode !== 0) {
        fs.rmSync(staging, { recursive: true, force: true });
        return { error: `npm ci of the k0lmena engine ${result.timedOut ? 'timed out' : `exited with ${result.exitCode}`}`, output: tail(`${result.stdout}\n${result.stderr}`) };
      }
      fs.writeFileSync(path.join(staging, INSTALLED), `${platform}\n${new Date().toISOString()}\n`);
      fs.rmSync(target, { recursive: true, force: true });
      fs.renameSync(staging, target);
      return { modules };
    } finally {
      fs.rmSync(`${target}.lock`, { recursive: true, force: true });
    }
  }
}

const INSTALL_TIMEOUT_MS = 30 * 60_000;
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * Takes the install lock of one lockfile: a directory, since creating one is atomic. Returns
 * 'installed' when another worker finished meanwhile. A lock older than an installation can last
 * belongs to a worker that died while installing, and is taken over.
 */
export async function acquireInstallLock(lock: string, installed: () => boolean, pollMs = 2000): Promise<'acquired' | 'installed' | 'timeout'> {
  const deadline = Date.now() + INSTALL_TIMEOUT_MS + 5 * 60_000;
  for (;;) {
    if (installed()) return 'installed';
    try {
      fs.mkdirSync(lock);
      return 'acquired';
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
    }
    try {
      if (Date.now() - fs.statSync(lock).mtimeMs > INSTALL_TIMEOUT_MS + 60_000) {
        fs.rmSync(lock, { recursive: true, force: true });
        continue;
      }
    } catch {
      continue; // Released between the two calls: try again at once.
    }
    if (Date.now() > deadline) return 'timeout';
    await sleep(pollMs);
  }
}

function isLink(file: string): boolean {
  try {
    return fs.lstatSync(file).isSymbolicLink();
  } catch {
    return false;
  }
}

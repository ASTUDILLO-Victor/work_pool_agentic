// The QA Lead (WP-ADR-034, WORK-POOL-AGENT.md section 7): when QA tests fail on a verified, healthy
// environment, an agent with read-only access classifies the cause of each failure. The verdict is
// still computed by the code, now from that classification (matrix 7.3): product -> FAILED and a
// rework; data or automation -> BLOCKED for the person, with no rework and no contract; environment
// -> INFRA_FAILURE. The Lead can never make a failed test pass. A failure it does not classify, or a
// Lead run that fails, counts as product: exactly what happened before there was a Lead.
import fs from 'node:fs';
import path from 'node:path';
import { addWorktree, diffText, git, removeWorktree } from '../git.ts';
import { DEFAULT_EXTRA_TOOLS } from '../guard/policy.ts';
import type { Lease } from '../leases.ts';
import { DEFAULT_LEAD_SETTINGS, type Project } from '../projects.ts';
import type { ResultEnvelope } from '../provider/envelope.ts';
import type { RunRequest } from '../provider/types.ts';
import type { FailedTest, SuiteResult, VerificationLevel } from '../qa/adapters.ts';
import type { WorkItem } from '../queue.ts';
import { nextRunId, recordRun } from '../runs.ts';
import { projectContext, runsDir, withHeartbeat, workspaceDir, type HandlerContext } from './context.ts';
import { contractOf, specTaskOf, type Subject } from './followups.ts';
import { blockedTestLine, failedTestLine, type DevJudgement } from './verdicts.ts';

export const FAILURE_CAUSES = ['product', 'data', 'automation', 'environment'] as const;
export type FailureCause = (typeof FAILURE_CAUSES)[number];

export interface ClassifiedFailure {
  test: string;
  /** The suite's own failure message. */
  message: string;
  cause: FailureCause;
  /** The Lead's evidence for the cause; for an unclassified failure, why it counts as product. */
  reason: string;
  /** False when the Lead did not classify it and it counts as product by default. */
  classified: boolean;
}

export interface Classification {
  failures: ClassifiedFailure[];
  /** What made the classification incomplete: a failed run, findings that name no failing test. */
  problems: string[];
  summary: string;
}

const MAX_DIFF_CHARS = 30_000;
const MAX_TAIL_CHARS = 6_000;
const MAX_MESSAGE_CHARS = 1_500;
const MAX_CLASSIFIED = 50;

const tail = (text: string, max = MAX_TAIL_CHARS): string => (text.length > max ? `[...]\n${text.slice(-max)}` : text);
const clip = (text: string, max: number): string => (text.length > max ? `${text.slice(0, max)} [...]` : text);
const normalize = (name: string): string => name.trim().replace(/^\d+\.\s+/, '').replace(/^["'`]+|["'`]+$/g, '').trim();

/**
 * Reads the Lead's findings: one per failing test, `location` the test name as listed, `description`
 * starting with the cause and a colon. Anything else is a problem; a test left out counts as product.
 */
export function parseClassification(failures: FailedTest[], envelope: ResultEnvelope | null, runProblem: string | null = null): Classification {
  const problems = runProblem ? [runProblem] : [];
  const byName = new Map<string, { cause: FailureCause; reason: string }>();
  const names = new Map(failures.map((failure) => [normalize(failure.name), failure.name]));
  for (const finding of envelope?.findings ?? []) {
    const name = names.get(normalize(finding.location));
    const match = /^\s*(product|data|automation|environment)\s*:\s*([\s\S]*)$/i.exec(finding.description);
    if (!name) {
      problems.push(`a finding names no failing test: ${clip(finding.location, 120)}`);
      continue;
    }
    if (!match) {
      problems.push(`the finding for "${name}" does not start with a cause`);
      continue;
    }
    if (byName.has(name)) {
      problems.push(`"${name}" was classified more than once; the first classification counts`);
      continue;
    }
    byName.set(name, { cause: match[1]!.toLowerCase() as FailureCause, reason: match[2]!.trim() });
  }
  const classified = failures.map((failure): ClassifiedFailure => {
    const found = byName.get(failure.name);
    return found
      ? { test: failure.name, message: failure.message, cause: found.cause, reason: found.reason, classified: true }
      : { test: failure.name, message: failure.message, cause: 'product', reason: 'not classified by the Lead: it counts as a product failure', classified: false };
  });
  const missing = classified.filter((failure) => !failure.classified).length;
  if (missing > 0 && !runProblem) problems.push(`${missing} failing test(s) were not classified and count as product failures`);
  return { failures: classified, problems, summary: envelope?.summary ?? '' };
}

export interface ClassifiedJudgement {
  judgement: DevJudgement;
  /** Literal product failures: the contract a rework must satisfy. Empty unless FAILED. */
  contract: string[];
  /** For the rework or the person: the Lead's reading, and the failures that are not the developer's. */
  notes: string[];
}

/**
 * Matrix 7.3 over the classification. An environment cause anywhere means the run cannot judge the
 * product (QA.txt section 13); otherwise any product failure fails the change; otherwise the suite
 * or its data is at fault and the person decides.
 */
export function applyClassification(suite: Pick<SuiteResult, 'blocked'>, classification: Classification): ClassifiedJudgement {
  const blocked = (suite.blocked ?? []).map(blockedTestLine);
  const of = (cause: FailureCause) => classification.failures.filter((failure) => failure.cause === cause);
  const line = (failure: ClassifiedFailure) => `QA test "${failure.test}" (${failure.cause}): ${failure.reason}`;
  const problems = classification.problems.map((problem) => `Lead: ${problem}`);
  const environment = of('environment');
  if (environment.length > 0) {
    return {
      judgement: { verdict: 'INFRA_FAILURE', status: 'failed', reasons: [...environment.map((f) => `QA test "${f.test}" failed because of the environment: ${f.reason}`), ...blocked] },
      contract: [],
      notes: [...classification.failures.filter((f) => f.cause !== 'environment').map(line), ...problems],
    };
  }
  const product = of('product');
  if (product.length > 0) {
    const reasons = product.map((f) => failedTestLine({ name: f.test, message: f.message }));
    return {
      judgement: { verdict: 'FAILED', status: 'completed', reasons: [...reasons, ...blocked] },
      contract: reasons,
      notes: [
        ...product.filter((f) => f.classified).map((f) => `Lead on "${f.test}": ${f.reason}`),
        ...classification.failures.filter((f) => f.cause !== 'product').map((f) => `Not part of this rework: ${line(f)}`),
        ...problems,
      ],
    };
  }
  return {
    judgement: { verdict: 'BLOCKED', status: 'blocked', reasons: [...classification.failures.map((f) => `QA test "${f.test}" cannot judge the product (${f.cause}): ${f.reason}`), ...blocked] },
    contract: [],
    notes: problems,
  };
}

export interface LeadContext {
  item: WorkItem;
  subject: Subject;
  level: VerificationLevel;
  failures: FailedTest[];
  suiteOutput: string;
  logs: string;
  diff: string;
  suiteAvailable: boolean;
}

export function leadPrompt(context: LeadContext): string {
  const { item, subject } = context;
  const truncated = context.diff.length > MAX_DIFF_CHARS;
  const listed = context.failures.slice(0, MAX_CLASSIFIED);
  const contract = contractOf(item);
  const task = specTaskOf(item);
  return [
    'You are the QA Lead of this project. A QA run of the change below failed.',
    `The harness already verified the deployed version (${context.level}) of commit ${subject.commit} and that the environment answered before and after the tests.`,
    'Your job is to classify the cause of each failing test. You do not decide the verdict: the harness computes it from your classification, and nothing you write can make a failing test pass.',
    '',
    'Causes, as the team\'s QA standard defines them:',
    '- product: the system does something different from the rule, with valid data. The change, or code it relies on, is wrong.',
    '- data: the record or precondition the test needs does not hold (missing or stale seed, wrong fixture), so the test cannot judge the product.',
    '- automation: the test itself is wrong: a broken route or locator, an insufficient wait, a hardcoded value, or an expectation that contradicts the goal and the specification.',
    '- environment: the QA environment, not the code: a dependency or service unavailable, network, expired credentials, its configuration.',
    '',
    'Rules:',
    '- Classify every failing test listed below exactly once.',
    '- If the evidence does not clearly show another cause, the cause is product. A wrong "data" or "automation" call hides a real defect from the developers; a wrong "product" call only costs a rework.',
    '- An expectation that matches the goal of the change, the product contract or the specification is never "automation" just because the code disagrees with it.',
    '',
    `Goal of the change: ${item.envelope.goal}`,
    ...(contract.length > 0 ? ['Product contract: earlier QA failures of this change that it must fix:', ...contract.map((line) => `- ${line.split('\n')[0]}`)] : []),
    ...(task ? ['Acceptance scenarios of the approved specification:', ...task.scenarios.map((scenario) => scenario.text)] : []),
    '',
    'Your working directory holds app/, the application at the tested commit' +
      (context.suiteAvailable ? ', and suite/, the QA suite at the pinned version that ran.' : '. The source of the QA suite is not available; rely on the messages and the output.') +
      ' Read any file you need. Do not modify files; you cannot run commands.',
    '',
    `The diff from the base to the tested commit${truncated ? ` (truncated to ${MAX_DIFF_CHARS} characters)` : ''}:`,
    '```diff',
    truncated ? context.diff.slice(0, MAX_DIFF_CHARS) : context.diff,
    '```',
    '',
    `Failing tests (${context.failures.length}${context.failures.length > listed.length ? `, the first ${listed.length} listed; the rest count as product` : ''}):`,
    ...listed.flatMap((failure, index) => [`${index + 1}. ${failure.name}`, `   ${clip(failure.message, MAX_MESSAGE_CHARS).replace(/\n/g, '\n   ')}`]),
    '',
    'End of the suite output:',
    '```',
    tail(context.suiteOutput),
    '```',
    'End of the application and deployment logs:',
    '```',
    tail(context.logs) || '(none)',
    '```',
    '',
    'Return the result envelope with one finding per failing test: location set to the test name exactly as listed (without its number), ' +
      'and description starting with the cause and a colon (product:, data:, automation: or environment:), followed by the evidence that shows it: ' +
      'a file and line, a log line or the message. Severity high for product, medium otherwise. ' +
      'Set validation to "fail", status to "complete" when every test is classified, and summary to one sentence on what went wrong. ' +
      'In limits, state what you could not check; never leave it empty.',
  ].join('\n');
}

/** The Lead run: read tools only, no commands, a guard with nothing writable, over its own workspace. */
export function buildLeadRequest(options: { project: Project; root: string; appRoot: string; prompt: string; runId: string; rawDir: string; model: string }): RunRequest {
  const settings = options.project.profile.qa?.lead ?? DEFAULT_LEAD_SETTINGS;
  return {
    runId: options.runId,
    cwd: options.root,
    prompt: options.prompt,
    appendSystemPrompt: projectContext(options.project.profile, options.appRoot),
    model: options.model,
    effort: settings.effort,
    allowedTools: ['Read', 'Glob', 'Grep'],
    maxBudgetUsd: settings.budgetUsd,
    timeoutMs: settings.timeoutMinutes * 60_000,
    isolation: 'harness-only',
    rawDir: options.rawDir,
    guard: { root: options.root, writeAllow: [], writeDeny: [], commands: [], pathCommands: [], extraTools: DEFAULT_EXTRA_TOOLS },
  };
}

export interface LeadResult extends ClassifiedJudgement {
  classification: Classification;
  runId: string | null;
}

/**
 * Runs the Lead over a FAILED QA judgement and applies its classification. Never throws: without a
 * usable classification every failure stays a product failure, as the code alone decided.
 */
export async function classifyFailures(
  ctx: HandlerContext,
  run: { item: WorkItem; lease: Lease | Lease[]; project: Project; subject: Subject; level: VerificationLevel; suite: SuiteResult; logs: string },
): Promise<LeadResult> {
  const { item, project, subject, suite } = run;
  const workItemLease = Array.isArray(run.lease) ? run.lease[0]! : run.lease;
  const workspace = `${workspaceDir(ctx, item.id)}-lead`;
  const appRoot = path.join(workspace, 'app');
  const suiteRoot = path.join(workspace, 'suite');
  const qa = project.profile.qa!;
  let runId: string | null = null;
  let envelope: ResultEnvelope | null = null;
  let runProblem: string | null = null;
  /** Best effort, before and after: the classification matters more than a leftover folder. */
  const cleanup = (): void => {
    for (const [repo, dir] of [[subject.repo, appRoot], [qa.suite.repo, suiteRoot]] as const) {
      try {
        if (fs.existsSync(dir)) removeWorktree(repo, dir);
        // A worktree whose folder is already gone stays registered, and a new one at the same path is refused.
        else git(repo, 'worktree', 'prune');
      } catch {
        // A worktree git could not remove, or a repository that is not here; the folder goes below.
      }
    }
    try {
      fs.rmSync(workspace, { recursive: true, force: true });
    } catch {
      // Locked by another process on Windows: the next run tries again.
    }
  };
  try {
    cleanup();
    fs.mkdirSync(workspace, { recursive: true });
    addWorktree(subject.repo, appRoot, { from: subject.commit });
    let suiteAvailable = false;
    try {
      addWorktree(qa.suite.repo, suiteRoot, { from: qa.suite.ref });
      suiteAvailable = true;
    } catch {
      // The suite repository is not reachable from here: the Lead works from the messages and the output.
    }
    const root = fs.realpathSync.native(workspace);
    const prompt = leadPrompt({ item, subject, level: run.level, failures: suite.failures, suiteOutput: suite.output, logs: run.logs, diff: diffText(subject.repo, subject.base, subject.commit), suiteAvailable });
    runId = await nextRunId(ctx.db, item.id);
    const request = buildLeadRequest({ project, root, appRoot: path.join(root, 'app'), prompt, runId, rawDir: runsDir(ctx, item.id), model: ctx.model });
    const startedAt = ctx.now();
    ctx.log(`${item.id}: Lead run started on ${suite.failures.length} failing test(s) (effort ${request.effort})`);
    const outcome = await withHeartbeat(ctx, run.lease, () => ctx.provider.run(request));
    envelope = outcome.status === 'ok' ? outcome.envelope : null;
    if (!envelope) runProblem = `the Lead run ended with ${outcome.status} and no usable result`;
    await recordRun(ctx.db, {
      runId,
      workItemId: item.id,
      leaseId: workItemLease.leaseId,
      fencingToken: workItemLease.fencingToken,
      provider: ctx.provider.name,
      startedAt,
      finishedAt: ctx.now(),
      notes: { role: 'lead', failures: suite.failures.length, findings: envelope?.findings.length ?? 0 },
    }, request, outcome);
  } catch (error) {
    runProblem = `the Lead could not run: ${(error as Error).message}`;
  } finally {
    cleanup();
  }

  const classification = parseClassification(suite.failures.slice(0, MAX_CLASSIFIED), envelope, runProblem);
  // Beyond the listed ones nothing was asked: they count as product failures.
  for (const failure of suite.failures.slice(MAX_CLASSIFIED)) {
    classification.failures.push({ test: failure.name, message: failure.message, cause: 'product', reason: 'not listed to the Lead: it counts as a product failure', classified: false });
  }
  return { ...applyClassification(suite, classification), classification, runId };
}

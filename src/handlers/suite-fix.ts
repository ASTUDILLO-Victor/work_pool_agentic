// Suite rework (WP-ADR-041, matrix 7.3): a QA the Lead blocked on the suite or its data, or whose
// suite has steps it cannot run, gets the suite fixed by an agent in a branch of the suite repository.
// The agent writes only the suite's test folders and reads the change at the tested commit. The fix is
// then tested by running QA again on the same commit, and the person approves the suite change on its
// own before the project pins it. Nothing here ever changes what the project pins.
import fs from 'node:fs';
import path from 'node:path';
import { tx } from '../events.ts';
import { addWorktree, changedFiles, commitAll, diffText, git, removeWorktree, sha256 } from '../git.ts';
import { matchesAny } from '../glob.ts';
import { DEFAULT_EXTRA_TOOLS } from '../guard/policy.ts';
import type { Lease } from '../leases.ts';
import { requireProject } from '../projects.ts';
import type { RunRequest } from '../provider/types.ts';
import type { SuiteProfile } from '../qa/adapters.ts';
import { DEFAULT_K0LMENA_DIR } from '../qa/suite-k0lmena.ts';
import { completeItem, markRunning, submit, type WorkItem, type WorkItemEnvelope } from '../queue.ts';
import { retryOrClose } from '../retries.ts';
import { nextRunId, recordRun } from '../runs.ts';
import { actorOf, projectContext, runsDir, withHeartbeat, workspaceDir, type HandlerContext } from './context.ts';
import { approvalItem, suiteFixOf, suiteQaItem, type Subject, type SuiteFix, type SuiteOverride } from './followups.ts';
import { deriveReviewVerdict } from './verdicts.ts';

/** Where a suite keeps its tests and their data; the engine, its configuration and its packages stay closed. */
export function suiteTestFolders(suite: SuiteProfile): string[] {
  if (suite.kind === 'node-test') return ['test/**'];
  const dir = suite.dir ?? DEFAULT_K0LMENA_DIR;
  return ['api', 'web'].flatMap((area) => [`${dir}/${area}/features/**`, `${dir}/${area}/steps/**`]);
}

const MAX_DIFF_CHARS = 30_000;

export function suiteFixPrompt(item: WorkItem, fix: SuiteFix, diff: string): string {
  const truncated = diff.length > MAX_DIFF_CHARS;
  return [
    'You fix a QA suite so that it can judge a change. You do not change the application.',
    'QA ran the change below on its exact deployed commit, in a healthy environment, and these tests failed or could not run. The QA Lead put the cause on the suite or on its data, not on the product:',
    ...fix.failures.map((failure, index) => `${index + 1}. ${failure.test} (${failure.cause}): ${failure.reason}\n   Suite message: ${failure.message.split('\n').slice(0, 6).join('\n   ')}`),
    '',
    `Goal of the change under test: ${item.envelope.goal}`,
    'Your working directory holds suite/, the QA suite at the version that ran (you may edit it), and app/, the application at the tested commit (read only).',
    `You may write only these folders of the suite: ${fix.allow.map((glob) => `suite/${glob}`).join(', ')}. Nothing else is writable, and you cannot run commands.`,
    '',
    'Rules:',
    '- Make each test above check the product correctly: fix a stale route or locator, a wrong wait, the test\'s own data or preconditions, or an expectation the goal of the change has made outdated.',
    '- Never loosen an assertion just to accept what the application does now: an expectation only changes when the goal of the change, read together with the application code, shows that the new behavior is the intended one. If you cannot tell, leave that test as it is and say so in limits.',
    '- Do not delete, skip or empty a test, and do not touch tests other than those above unless they share the exact code you fix.',
    '- A person reviews your diff before the project uses it, and QA runs again with it first.',
    '',
    `The diff of the change under test${truncated ? ` (truncated to ${MAX_DIFF_CHARS} characters)` : ''}:`,
    '```diff',
    truncated ? diff.slice(0, MAX_DIFF_CHARS) : diff,
    '```',
    'When you finish, return the result envelope: validation "pass" if every test above is fixed, "fail" if you could not fix one; one finding per test you changed or left, with its file and what you did. In limits, state what you could not check; never leave it empty.',
  ].join('\n');
}

export async function handleSuiteFix(ctx: HandlerContext, item: WorkItem, lease: Lease): Promise<void> {
  const actor = actorOf(ctx);
  const fix = suiteFixOf(item);
  if (!fix) throw new Error(`${item.id} is not a suite rework.`);
  const subject = item.envelope.subject as Subject;
  const project = await requireProject(ctx.db, item.projectId);
  await markRunning(ctx.db, item.id, lease.fencingToken, ctx.now(), actor);

  const workspace = `${workspaceDir(ctx, item.id)}-suite`;
  const appRoot = path.join(workspace, 'app');
  const suiteRoot = path.join(workspace, 'suite');
  const branch = `suite/${item.id}`;
  removeWorktree(subject.repo, appRoot);
  removeWorktree(fix.suite_repo, suiteRoot, branch);
  fs.rmSync(workspace, { recursive: true, force: true });
  fs.mkdirSync(workspace, { recursive: true });
  addWorktree(subject.repo, appRoot, { from: subject.commit });
  addWorktree(fix.suite_repo, suiteRoot, { from: fix.from_ref, branch });
  const root = fs.realpathSync.native(workspace);

  const settings = project.profile.dev;
  const request: RunRequest = {
    runId: await nextRunId(ctx.db, item.id),
    cwd: root,
    prompt: suiteFixPrompt(item, fix, diffText(subject.repo, subject.base, subject.commit)),
    appendSystemPrompt: projectContext(project.profile, path.join(root, 'app')),
    model: ctx.model,
    effort: settings.effort,
    allowedTools: ['Read', 'Glob', 'Grep'],
    maxBudgetUsd: settings.budgetUsd,
    timeoutMs: settings.timeoutMinutes * 60_000,
    isolation: 'harness-only',
    rawDir: runsDir(ctx, item.id),
    guard: { root, writeAllow: fix.allow.map((glob) => `suite/${glob}`), writeDeny: ['app/**'], commands: [], pathCommands: [], extraTools: DEFAULT_EXTRA_TOOLS },
  };
  const startedAt = ctx.now();
  ctx.log(`${item.id}: suite rework started on ${fix.failures.length} test(s) of ${path.basename(fix.suite_repo)}`);
  const outcome = await withHeartbeat(ctx, lease, () => ctx.provider.run(request));

  const changed = changedFiles(suiteRoot);
  const stray = changed.filter((file) => !matchesAny(file, fix.allow));
  const reasons: string[] = [];
  const run = deriveReviewVerdict(outcome.status, outcome.envelope);
  if (run.verdict === 'INFRA_FAILURE') reasons.push(...run.reasons);
  else if (outcome.status !== 'ok') reasons.push(`the suite rework run ended with ${outcome.status}`);
  if (changed.length === 0) reasons.push('the agent changed nothing in the suite');
  if (stray.length > 0) reasons.push(`files changed outside the suite's test folders: ${stray.join(', ')}`);
  const computed = run.verdict === 'INFRA_FAILURE'
    ? run
    : reasons.length > 0
      ? { verdict: 'BLOCKED' as const, status: 'blocked' as const, reasons: [...reasons, ...(outcome.envelope?.limits ?? [])] }
      : { verdict: outcome.envelope?.validation === 'fail' ? ('PASSED_WITH_WARNINGS' as const) : ('PASSED' as const), status: 'completed' as const, reasons: outcome.envelope?.validation === 'fail' ? ['the agent could not fix every test', ...(outcome.envelope?.limits ?? [])] : [] };

  await recordRun(ctx.db, {
    runId: request.runId,
    workItemId: item.id,
    leaseId: lease.leaseId,
    fencingToken: lease.fencingToken,
    provider: ctx.provider.name,
    startedAt,
    finishedAt: ctx.now(),
    notes: { role: 'suite-fix', verdict: computed.verdict, reasons: computed.reasons, changed, outOfScope: stray },
  }, request, outcome);

  const cleanup = (keepBranch: boolean) => {
    removeWorktree(subject.repo, appRoot);
    removeWorktree(fix.suite_repo, suiteRoot, keepBranch ? undefined : branch);
    fs.rmSync(workspace, { recursive: true, force: true });
  };
  const decision = await retryOrClose(ctx, item, lease, computed, { usageLimit: outcome.status === 'usage_limit' });
  if (decision.scheduled) {
    cleanup(false);
    return;
  }
  const judgement = decision.judgement;
  const now = ctx.now();
  let followUp: WorkItemEnvelope;
  let override: SuiteOverride | null = null;
  if (judgement.verdict === 'PASSED' || judgement.verdict === 'PASSED_WITH_WARNINGS') {
    const commit = commitAll(suiteRoot, `${item.id}: fix the suite for QA ${fix.qa_item}`);
    override = {
      ref: commit,
      subject: { repo: fix.suite_repo, branch, base: fix.from_ref, commit, diff_sha256: sha256(diffText(fix.suite_repo, fix.from_ref, commit)) },
      fix_item: item.id,
      from_ref: fix.from_ref,
    };
    followUp = suiteQaItem(item, project, override, now);
  } else {
    followUp = approvalItem(item, subject, `QA stays BLOCKED, and the suite could not be fixed: ${judgement.reasons.join(' | ')}`, now);
  }

  await tx(ctx.db, async (client) => {
    await completeItem(client, item.id, lease.fencingToken, {
      status: judgement.status,
      verdict: judgement.verdict,
      details: { reasons: judgement.reasons, changed, suite_commit: override?.ref ?? null, branch: override ? branch : null, next: `${followUp.type}:${followUp.id}` },
    }, now, actor);
    await submit(client, followUp, now, actor);
  });
  ctx.log(`${item.id}: suite rework ${judgement.verdict}${override ? ` (${changed.length} file(s), ${override.ref.slice(0, 12)} on ${branch})` : ''} -> ${followUp.type} ${followUp.id}`);
  cleanup(Boolean(override));
  // The suite repository keeps the branch; its main line never moves here.
  if (override) git(fix.suite_repo, 'worktree', 'prune');
}

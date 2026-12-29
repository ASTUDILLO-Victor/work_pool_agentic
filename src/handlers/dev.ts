// dev and rework items: an agent changes the code in its own worktree; the harness verifies,
// commits and hands off (WORK-POOL-AGENT.md sections 3, 8 and 10; WP-ADR-016).
import fs from 'node:fs';
import { tx } from '../events.ts';
import { addWorktree, changedFiles, commitAll, diffLineCount, diffText, headSha, removeWorktree, sha256 } from '../git.ts';
import { matchesAny } from '../glob.ts';
import { ALWAYS_DENIED_WRITES, DEFAULT_EXTRA_TOOLS } from '../guard/policy.ts';
import { consult } from '../knowledge/consult.ts';
import type { Lease } from '../leases.ts';
import { requireProject, type Project } from '../projects.ts';
import type { RunRequest } from '../provider/types.ts';
import { completeItem, markRunning, setBranch, submit, type WorkItem, type WorkItemEnvelope } from '../queue.ts';
import { retryOrClose } from '../retries.ts';
import { nextRunId, recordRun } from '../runs.ts';
import { actorOf, checkPermissions, commandLine, projectContext, runChecks, runSetup, runsDir, withHeartbeat, workspaceDir, type HandlerContext } from './context.ts';
import { approvalItem, MAX_REWORK_CYCLES, reviewItem, reworkCount, reworkItem, type Subject } from './followups.ts';
import { devPrompt } from './prompts.ts';
import { weakenedTestFiles } from './test-integrity.ts';
import { deriveDevVerdict, isPassing, type CheckResult, type DevJudgement } from './verdicts.ts';

export function outOfScope(files: string[], scope: { allow: string[]; deny?: string[] }): string[] {
  return files.filter((file) => !matchesAny(file, scope.allow) || matchesAny(file, scope.deny ?? []) || matchesAny(file, ALWAYS_DENIED_WRITES));
}

function findingsFor(judgement: DevJudgement, checks: CheckResult[]): string[] {
  const failedOutput = checks.filter((c) => !c.passed).map((c) => `Output of \`${c.command}\` (last lines):\n${c.outputTail.slice(-1200)}`);
  return [...judgement.reasons, ...failedOutput];
}

/** The diff hash of an empty diff: the change cancels out against its base. */
export const EMPTY_DIFF_SHA256 = sha256('');

async function nextAfterDev(ctx: HandlerContext, item: WorkItem, judgement: DevJudgement, subject: Subject | null, checks: CheckResult[], start: { ref: string; baseSha: string }): Promise<WorkItemEnvelope | null> {
  const now = ctx.now();
  if (isPassing(judgement.verdict) && subject?.diff_sha256 === EMPTY_DIFF_SHA256) {
    // Nothing to review or test: the branch ends up identical to its base (for example, a rework that reverted an accidental change).
    return approvalItem(item, null, `The change cancels out: ${subject.branch} at ${subject.commit.slice(0, 12)} is identical to its base ${subject.base.slice(0, 12)}. There is nothing to merge; consider dropping the branch.`, now);
  }
  if (isPassing(judgement.verdict) && subject) return reviewItem(item, subject, now);
  if (judgement.verdict === 'BLOCKED') return approvalItem(item, null, `The agent is blocked: ${judgement.reasons.join(' | ')}`, now);
  if (judgement.verdict === 'FAILED') {
    if ((await reworkCount(ctx.db, item.id)) < MAX_REWORK_CYCLES) return reworkItem(item, findingsFor(judgement, checks), { baseRef: start.ref, baseSha: start.baseSha }, now);
    return approvalItem(item, null, `Tie-break: the change failed after ${MAX_REWORK_CYCLES} rework cycles. Last reasons: ${judgement.reasons.join(' | ')}`, now);
  }
  return null; // INFRA_FAILURE: nothing to hand off; the item stays failed and visible.
}

export async function handleDev(ctx: HandlerContext, item: WorkItem, lease: Lease): Promise<void> {
  const actor = actorOf(ctx);
  const token = lease.fencingToken;
  const project: Project = await requireProject(ctx.db, item.projectId);
  const repo = project.profile.repo;
  const settings = project.profile.dev;
  await markRunning(ctx.db, item.id, token, ctx.now(), actor);

  // A fresh worktree on the item's own branch; an earlier attempt of the same item is discarded.
  const branch = `wp/${item.id}`;
  const worktree = workspaceDir(ctx, item.id);
  removeWorktree(repo, worktree, branch);
  const startRef = typeof item.envelope.base_ref === 'string' ? item.envelope.base_ref : project.profile.defaultBranch;
  addWorktree(repo, worktree, { from: startRef, branch });
  await setBranch(ctx.db, item.id, token, branch, ctx.now());
  const root = fs.realpathSync.native(worktree);
  const startSha = headSha(root);
  const baseSha = typeof item.envelope.base_sha === 'string' ? item.envelope.base_sha : startSha;
  const setup = project.profile.setup ?? [];
  if (setup.length > 0) {
    ctx.log(`${item.id}: preparing the worktree (${setup.map(commandLine).join('; ')})`);
    await withHeartbeat(ctx, lease, () => runSetup(setup, root, ctx.dataDir));
  }

  const checks = item.envelope.checks ?? [];
  const { commands, pathCommands, allowedTools } = checkPermissions(checks);
  const request: RunRequest = {
    runId: await nextRunId(ctx.db, item.id),
    cwd: root,
    prompt: devPrompt(item, await consult(ctx, project, item)),
    appendSystemPrompt: projectContext(project.profile, root),
    model: ctx.model,
    effort: settings.effort,
    allowedTools,
    maxBudgetUsd: settings.budgetUsd,
    timeoutMs: settings.timeoutMinutes * 60_000,
    isolation: 'harness-only',
    rawDir: runsDir(ctx, item.id),
    guard: { root, writeAllow: item.envelope.scope.allow, writeDeny: item.envelope.scope.deny ?? [], commands, pathCommands, extraTools: DEFAULT_EXTRA_TOOLS },
  };

  const startedAt = ctx.now();
  ctx.log(`${item.id}: ${item.type} run started (effort ${request.effort}, budget USD ${request.maxBudgetUsd})`);
  const outcome = await withHeartbeat(ctx, lease, () => ctx.provider.run(request));
  const finishedAt = ctx.now();

  // Facts gathered by the harness, in this order: what changed (before the checks can create
  // anything), then whether the checks pass.
  const changed = changedFiles(root);
  const strayFiles = outOfScope(changed, item.envelope.scope);
  const diffLines = diffLineCount(root);
  const weakenedTests = weakenedTestFiles(root, baseSha, changed, settings.testFiles ?? []);
  const checkResults = await withHeartbeat(ctx, lease, () => runChecks(root, checks, settings.timeoutMinutes * 60_000, runsDir(ctx, item.id)));
  const computed = deriveDevVerdict({
    runStatus: outcome.status,
    envelope: outcome.envelope,
    checks: checkResults,
    changed,
    outOfScope: strayFiles,
    diffLines,
    weakenedTests,
    ...(settings.maxDiffLines !== undefined ? { maxDiffLines: settings.maxDiffLines } : {}),
  });

  await recordRun(ctx.db, {
    runId: request.runId,
    workItemId: item.id,
    leaseId: lease.leaseId,
    fencingToken: token,
    provider: ctx.provider.name,
    startedAt,
    finishedAt,
    notes: { verdict: computed.verdict, reasons: computed.reasons, checks: checkResults.map(({ outputTail: _, ...rest }) => rest), changed, outOfScope: strayFiles, diffLines, weakenedTests },
  }, request, outcome);

  // A timeout or a usage limit is not the change's fault: another attempt, later (WP-ADR-037).
  const decision = await retryOrClose(ctx, item, lease, computed, { usageLimit: outcome.status === 'usage_limit' });
  if (decision.scheduled) return;
  const judgement = decision.judgement;

  let subject: Subject | null = null;
  if (isPassing(judgement.verdict)) {
    const commit = commitAll(root, `${item.id}: ${item.envelope.goal}`);
    subject = { repo, branch, base: baseSha, commit, diff_sha256: sha256(diffText(repo, baseSha, commit)) };
  }
  const followUp = await nextAfterDev(ctx, item, judgement, subject, checkResults, { ref: startSha, baseSha });

  await tx(ctx.db, async (client) => {
    await completeItem(client, item.id, token, {
      status: judgement.status,
      verdict: judgement.verdict,
      details: { reasons: judgement.reasons, branch, commit: subject?.commit ?? null, changed, outOfScope: strayFiles, next: followUp ? `${followUp.type}:${followUp.id}` : null },
    }, ctx.now(), actor);
    if (followUp) await submit(client, followUp, ctx.now(), actor);
  });
  ctx.log(`${item.id}: ${judgement.verdict}${followUp ? ` -> ${followUp.type} ${followUp.id}` : ''}${judgement.reasons.length ? ` (${judgement.reasons.join('; ')})` : ''}`);

  // The branch keeps the work; the worktree is only kept when something went wrong, for inspection.
  if (subject) removeWorktree(repo, worktree);
}

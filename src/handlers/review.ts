// review items: a second run with a clean context judges the change from its diff and the repository
// at the reviewed commit. Read-only: the guard allows no write and no command.
import fs from 'node:fs';
import { tx } from '../events.ts';
import { addWorktree, diffText, removeWorktree } from '../git.ts';
import { DEFAULT_EXTRA_TOOLS } from '../guard/policy.ts';
import type { Lease } from '../leases.ts';
import { requireProject } from '../projects.ts';
import type { RunRequest } from '../provider/types.ts';
import { completeItem, markRunning, submit, type WorkItem, type WorkItemEnvelope } from '../queue.ts';
import { nextRunId, recordRun } from '../runs.ts';
import { actorOf, commandLine, runsDir, withHeartbeat, workspaceDir, type HandlerContext } from './context.ts';
import { approvalItem, MAX_REWORK_CYCLES, qaItem, reworkCount, reworkItem, type Subject } from './followups.ts';
import { reviewPrompt } from './prompts.ts';
import { deriveReviewVerdict, type DevJudgement } from './verdicts.ts';

export async function handleReview(ctx: HandlerContext, item: WorkItem, lease: Lease): Promise<void> {
  const actor = actorOf(ctx);
  const token = lease.fencingToken;
  const project = await requireProject(ctx.db, item.projectId);
  const subject = item.envelope.subject as Subject;
  if (!subject?.commit) throw new Error(`Review ${item.id} has no subject to review.`);
  await markRunning(ctx.db, item.id, token, ctx.now(), actor);

  const worktree = workspaceDir(ctx, item.id);
  removeWorktree(subject.repo, worktree);
  addWorktree(subject.repo, worktree, { from: subject.commit });
  const root = fs.realpathSync.native(worktree);
  const diff = diffText(subject.repo, subject.base, subject.commit);
  const settings = project.profile.review;

  const request: RunRequest = {
    runId: await nextRunId(ctx.db, item.id),
    cwd: root,
    prompt: reviewPrompt(item, diff, (item.envelope.checks ?? []).map(commandLine)),
    appendSystemPrompt: project.profile.context,
    model: ctx.model,
    effort: settings.effort,
    allowedTools: ['Read', 'Glob', 'Grep'],
    maxBudgetUsd: settings.budgetUsd,
    timeoutMs: settings.timeoutMinutes * 60_000,
    isolation: 'harness-only',
    rawDir: runsDir(ctx, item.id),
    guard: { root, writeAllow: [], writeDeny: [], commands: [], extraTools: DEFAULT_EXTRA_TOOLS },
  };

  const startedAt = ctx.now();
  ctx.log(`${item.id}: review run started (effort ${request.effort})`);
  const outcome = await withHeartbeat(ctx, lease, () => ctx.provider.run(request));
  const judgement: DevJudgement = deriveReviewVerdict(outcome.status, outcome.envelope);

  await recordRun(ctx.db, {
    runId: request.runId,
    workItemId: item.id,
    leaseId: lease.leaseId,
    fencingToken: token,
    provider: ctx.provider.name,
    startedAt,
    finishedAt: ctx.now(),
    notes: { verdict: judgement.verdict, reasons: judgement.reasons, diffChars: diff.length },
  }, request, outcome);

  const now = ctx.now();
  let followUp: WorkItemEnvelope;
  if (judgement.verdict === 'PASSED') {
    followUp = project.profile.qa ? qaItem(item, project, subject, now) : approvalItem(item, subject, 'Review passed. The project has no QA profile.', now);
  } else if (judgement.verdict === 'FAILED' && (await reworkCount(ctx.db, item.id)) < MAX_REWORK_CYCLES) {
    followUp = reworkItem(item, judgement.reasons, { baseRef: subject.commit, baseSha: subject.base }, now);
  } else {
    const why = judgement.verdict === 'FAILED' ? `Tie-break: the review still fails after ${MAX_REWORK_CYCLES} rework cycles.` : `The review could not decide (${judgement.verdict}).`;
    followUp = approvalItem(item, subject, `${why} ${judgement.reasons.join(' | ')}`, now);
  }

  await tx(ctx.db, async (client) => {
    await completeItem(client, item.id, token, { status: judgement.status, verdict: judgement.verdict, details: { reasons: judgement.reasons, commit: subject.commit, next: `${followUp.type}:${followUp.id}` } }, ctx.now(), actor);
    await submit(client, followUp, ctx.now(), actor);
  });
  ctx.log(`${item.id}: review ${judgement.verdict} -> ${followUp.type} ${followUp.id}`);
  removeWorktree(subject.repo, worktree);
}

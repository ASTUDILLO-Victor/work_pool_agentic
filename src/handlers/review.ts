// review items: a second run with a clean context judges the change from its diff and the repository
// at the reviewed commit. The reviewer cannot write with its tools; it may run the item's checks,
// the same commands the harness already ran (owner decision of 2026-12-09, WP-ADR-018).
import fs from 'node:fs';
import { tx } from '../events.ts';
import { addWorktree, diffText, removeWorktree } from '../git.ts';
import { DEFAULT_EXTRA_TOOLS } from '../guard/policy.ts';
import { consult } from '../knowledge/consult.ts';
import type { Consulted } from '../knowledge/prompt.ts';
import type { Lease } from '../leases.ts';
import { requireProject, type Project } from '../projects.ts';
import type { RunRequest } from '../provider/types.ts';
import { completeItem, markRunning, submit, type WorkItem, type WorkItemEnvelope } from '../queue.ts';
import { retryOrClose } from '../retries.ts';
import { nextRunId, recordRun } from '../runs.ts';
import { actorOf, checkPermissions, projectContext, runSetup, runsDir, withHeartbeat, workspaceDir, type HandlerContext } from './context.ts';
import { approvalItem, MAX_REWORK_CYCLES, qaItem, reworkCount, reworkItem, type Subject } from './followups.ts';
import { reviewPrompt } from './prompts.ts';
import { deriveReviewVerdict, type DevJudgement } from './verdicts.ts';

/** The review run: read tools plus the item's checks, no write rule, a guard with no writable path. */
export function buildReviewRequest(options: { item: WorkItem; project: Project; root: string; diff: string; runId: string; rawDir: string; model: string; knowledge?: Consulted | null }): RunRequest {
  const settings = options.project.profile.review;
  const { commands, pathCommands, allowedTools } = checkPermissions(options.item.envelope.checks ?? []);
  return {
    runId: options.runId,
    cwd: options.root,
    prompt: reviewPrompt(options.item, options.diff, commands, pathCommands, options.knowledge ?? null),
    appendSystemPrompt: projectContext(options.project.profile, options.root),
    model: options.model,
    effort: settings.effort,
    allowedTools,
    maxBudgetUsd: settings.budgetUsd,
    timeoutMs: settings.timeoutMinutes * 60_000,
    isolation: 'harness-only',
    rawDir: options.rawDir,
    guard: { root: options.root, writeAllow: [], writeDeny: [], commands, pathCommands, extraTools: DEFAULT_EXTRA_TOOLS },
  };
}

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
  // The reviewer may run the checks (WP-ADR-018), so its worktree needs the same preparation.
  const setup = project.profile.setup ?? [];
  if (setup.length > 0) await withHeartbeat(ctx, lease, () => runSetup(setup, root, ctx.dataDir));
  const diff = diffText(subject.repo, subject.base, subject.commit);
  const request = buildReviewRequest({ item, project, root, diff, runId: await nextRunId(ctx.db, item.id), rawDir: runsDir(ctx, item.id), model: ctx.model, knowledge: await consult(ctx, project, item) });

  const startedAt = ctx.now();
  ctx.log(`${item.id}: review run started (effort ${request.effort})`);
  const outcome = await withHeartbeat(ctx, lease, () => ctx.provider.run(request));
  const computed: DevJudgement = deriveReviewVerdict(outcome.status, outcome.envelope);

  await recordRun(ctx.db, {
    runId: request.runId,
    workItemId: item.id,
    leaseId: lease.leaseId,
    fencingToken: token,
    provider: ctx.provider.name,
    startedAt,
    finishedAt: ctx.now(),
    notes: { verdict: computed.verdict, reasons: computed.reasons, diffChars: diff.length },
  }, request, outcome);

  // A timeout or a usage limit is no judgement on the change: another attempt, later (WP-ADR-037).
  const decision = await retryOrClose(ctx, item, lease, computed, { usageLimit: outcome.status === 'usage_limit' });
  if (decision.scheduled) {
    removeWorktree(subject.repo, worktree);
    return;
  }
  const judgement = decision.judgement;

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

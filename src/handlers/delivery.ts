// delivery items: deterministic, no model (WP-ADR-032). Replay an approved change onto the head of the
// mirrored base branch as harness/<item>, without OpenSpec; run the project's checks there, against the
// baseline of that base; then hand it to QA and to the person's push approval. A conflict or a failing
// check goes back to dev as a rework on the new base, unless the change was built on approved changes
// the base does not have yet: then it waits for them to be merged.
import fs from 'node:fs';
import { chainCommits, deliveredDiff, pendingApprovals, pushUrlOf, replayChain } from '../delivery.ts';
import { tx } from '../events.ts';
import { addWorktree, diffText, headSha, removeWorktree, sha256 } from '../git.ts';
import type { Lease } from '../leases.ts';
import { requireProject } from '../projects.ts';
import { completeItem, markRunning, setBranch, submit, type Verdict, type WorkItem, type WorkItemEnvelope } from '../queue.ts';
import { withoutBaselineOf } from '../scope.ts';
import { upstreamHead } from '../upstream.ts';
import { actorOf, runChecks, runSetup, runsDir, withHeartbeat, workspaceDir, type HandlerContext } from './context.ts';
import { approvalItem, deliveryRequestOf, MAX_REWORK_CYCLES, qaItem, reopenedOf, reworkCount, reworkItem, type Delivery, type Subject } from './followups.ts';
import type { CheckResult } from './verdicts.ts';

const short = (sha: string): string => sha.slice(0, 12);
const MAX_DIFF_IN_FINDINGS = 6000;

interface Outcome {
  verdict: Extract<Verdict, 'PASSED' | 'FAILED' | 'BLOCKED'>;
  reasons: string[];
  followUp: WorkItemEnvelope;
}

interface Failure {
  /** What went wrong, in one sentence. */
  problem: string;
  /** Everything a rework needs to know, starting with the problem. */
  findings: string[];
  /** Where a rework starts. */
  from: { baseRef: string; baseSha: string };
}

export async function handleDelivery(ctx: HandlerContext, item: WorkItem, lease: Lease): Promise<void> {
  const actor = actorOf(ctx);
  const token = lease.fencingToken;
  const project = await requireProject(ctx.db, item.projectId);
  const upstream = project.profile.upstream;
  if (!upstream) throw new Error(`Project ${item.projectId} has no upstream to deliver to.`);
  const request = deliveryRequestOf(item);
  if (!request) throw new Error(`Delivery ${item.id} does not say what to deliver.`);
  await markRunning(ctx.db, item.id, token, ctx.now(), actor);

  const { repo, defaultBranch: target } = project.profile;
  // Fails before any work when there is nowhere to push.
  const pushUrl = pushUrlOf(upstream);
  const base = headSha(repo, `refs/heads/${target}`);
  const branch = `harness/${item.id}`;
  const worktree = workspaceDir(ctx, item.id);
  removeWorktree(repo, worktree, branch);
  addWorktree(repo, worktree, { from: base, branch });
  await setBranch(ctx.db, item.id, token, branch, ctx.now());
  const root = fs.realpathSync.native(worktree);
  // The checks of the current profile: its Jest baseline belongs to this base, not to the old one.
  const checks = withoutBaselineOf(project.profile.dev.checks, reopenedOf(item));

  /**
   * After a conflict or a failing check. Built on approved changes the base lacks: wait for them, and a
   * person delivers it again once they are merged. Otherwise the base moved under the change: a rework
   * on it while cycles remain, then the person breaks the tie.
   */
  const afterFailure = async (failure: Failure): Promise<Outcome> => {
    const now = ctx.now();
    const waiting = await pendingApprovals(ctx.db, item.projectId, repo, request, base);
    if (waiting.length > 0) {
      const wait = `It was built on approved changes that ${target} does not have yet: ${waiting.join(', ')}. Once they are merged there, refresh the mirror and deliver it again: npm run harness -- deliver ${request.approval_id}`;
      return { verdict: 'BLOCKED', reasons: [failure.problem, wait], followUp: approvalItem(item, null, `${failure.problem} ${wait}`, now) };
    }
    if ((await reworkCount(ctx.db, item.id)) < MAX_REWORK_CYCLES) {
      return { verdict: 'FAILED', reasons: [failure.problem], followUp: { ...reworkItem(item, failure.findings, failure.from, now), checks } };
    }
    return { verdict: 'FAILED', reasons: [failure.problem], followUp: approvalItem(item, null, `Tie-break: the delivery failed and the change already used ${MAX_REWORK_CYCLES} rework cycles. ${failure.problem}`, now) };
  };

  const commits = chainCommits(repo, request, base);
  const replay = replayChain(root, commits);
  let outcome: Outcome;
  let subject: Subject | null = null;
  let checkResults: CheckResult[] = [];

  if (!replay.ok) {
    const problem = `The approved change does not apply on ${target} at ${short(base)}: commit ${short(replay.commit)} conflicts${replay.files.length ? ` in ${replay.files.join(', ')}` : ''} (${replay.reason}).`;
    const diff = deliveredDiff(repo, request.chain_base, request.commit);
    outcome = await afterFailure({
      problem,
      findings: [
        problem,
        `${target} moved since the change was developed. Make the same change on the current code; this is the approved diff${diff.length > MAX_DIFF_IN_FINDINGS ? ' (truncated)' : ''}:\n${diff.slice(0, MAX_DIFF_IN_FINDINGS)}`,
      ],
      from: { baseRef: base, baseSha: base },
    });
  } else if (diffText(repo, base, headSha(root)) === '') {
    const nothing = `Nothing to deliver: ${target} at ${short(base)} already has the approved change of ${request.approval_id}.`;
    outcome = { verdict: 'PASSED', reasons: [nothing], followUp: approvalItem(item, null, `${nothing} No push is needed.`, ctx.now()) };
  } else {
    const setup = project.profile.setup ?? [];
    if (setup.length > 0) {
      ctx.log(`${item.id}: preparing the delivery worktree`);
      await withHeartbeat(ctx, lease, () => runSetup(setup, root, ctx.dataDir));
    }
    checkResults = await withHeartbeat(ctx, lease, () => runChecks(root, checks, project.profile.dev.timeoutMinutes * 60_000, runsDir(ctx, item.id)));
    const failed = checkResults.filter((check) => !check.passed);
    const head = headSha(root);
    if (failed.length > 0) {
      const problem = `${failed.map((check) => `\`${check.command}\``).join(' and ')} fail${failed.length === 1 ? 's' : ''} on the delivery (${target} at ${short(base)}).`;
      outcome = await afterFailure({
        problem,
        findings: [problem, ...failed.map((check) => `Output of \`${check.command}\` (last lines):\n${check.outputTail.slice(-1200)}`)],
        from: { baseRef: head, baseSha: base },
      });
    } else {
      subject = { repo, branch, base, commit: head, diff_sha256: sha256(diffText(repo, base, head)) };
      let upstreamAhead: string | null = null;
      try {
        const teamHead = upstreamHead(repo, upstream, upstream.ref);
        if (teamHead && teamHead !== base) upstreamAhead = teamHead;
      } catch (error) {
        ctx.log(`${item.id}: could not read ${upstream.ref} of ${upstream.source}: ${(error as Error).message}`);
      }
      const delivery: Delivery = { approval_id: request.approval_id, branch, target, base, push_url: pushUrl, title: item.envelope.goal, replayed: replay.replayed, upstream_ahead: upstreamAhead };
      const done = `${replay.replayed.length} commit(s) replayed on ${target} at ${short(base)}; ${checkResults.length} check(s) pass.${upstreamAhead ? ` The team's branch is already at ${short(upstreamAhead)}: refresh the mirror before relying on this base.` : ''}`;
      const now = ctx.now();
      outcome = {
        verdict: 'PASSED',
        reasons: [done],
        followUp: project.profile.qa
          ? { ...qaItem(item, project, subject, now), checks, delivery }
          : { ...approvalItem(item, subject, `${done} The project has no QA profile.`, now), delivery },
      };
    }
  }

  const { verdict, reasons, followUp } = outcome;
  await tx(ctx.db, async (client) => {
    await completeItem(client, item.id, token, {
      status: verdict === 'PASSED' ? 'completed' : verdict === 'BLOCKED' ? 'blocked' : 'failed',
      verdict,
      details: {
        reasons,
        branch,
        base,
        commit: subject?.commit ?? null,
        replayed: replay.ok ? replay.replayed : [],
        checks: checkResults.map(({ outputTail: _, ...rest }) => rest),
        next: `${followUp.type}:${followUp.id}`,
      },
    }, ctx.now(), actor);
    await submit(client, followUp, ctx.now(), actor);
  });
  ctx.log(`${item.id}: delivery ${verdict} -> ${followUp.type} ${followUp.id} (${reasons[0]})`);

  // The branch keeps a delivery to push, or the replayed commit a rework starts from. A delivery that
  // has nothing in it, or that waits for other changes, is not worth a branch.
  if (subject) removeWorktree(repo, worktree);
  else if (verdict !== 'FAILED') removeWorktree(repo, worktree, branch);
}

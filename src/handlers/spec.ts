// spec items: an agent turns a one-line request into an OpenSpec change and a plan of dev items
// (WORK-POOL-AGENT.md section 3.6, WP-ADR-028). It reads the repository and writes only the change
// folder and the plan. The harness validates both, keeps the plan out of the repository, commits the
// change on the item branch and asks a person to approve it.
import fs from 'node:fs';
import path from 'node:path';
import { tx } from '../events.ts';
import { addWorktree, changedFiles, commitAll, diffText, headSha, removeWorktree, sha256 } from '../git.ts';
import { matchesAny } from '../glob.ts';
import { DEFAULT_EXTRA_TOOLS } from '../guard/policy.ts';
import { consult } from '../knowledge/consult.ts';
import type { Lease } from '../leases.ts';
import { DEFAULT_SPEC_SETTINGS, requireProject } from '../projects.ts';
import type { RunRequest } from '../provider/types.ts';
import { completeItem, markRunning, setBranch, submit, type WorkItem, type WorkItemEnvelope } from '../queue.ts';
import { retryOrClose } from '../retries.ts';
import { nextRunId, recordRun } from '../runs.ts';
import { locateOpenSpec, newChange, OPENSPEC_ENV, parseScenarios, parseTasks, specFiles, validateChange, validateCheck, type Scenario } from '../spec/openspec.ts';
import { checkPlan, PLAN_FILE, raiseRisks, type SpecPlan } from '../spec/plan.ts';
import { actorOf, checkPermissions, commandLine, projectContext, runsDir, withHeartbeat, workspaceDir, type HandlerContext } from './context.ts';
import { MAX_REWORK_CYCLES, specApprovalItem, specAttempts, specRetryItem, type SpecBase, type Subject } from './followups.ts';
import { specPrompt } from './prompts.ts';
import { deriveSpecVerdict, isPassing, type DevJudgement } from './verdicts.ts';

const read = (file: string): string => (fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : '');

function readPlan(root: string): { value: unknown; problem: string | null } {
  const file = path.join(root, PLAN_FILE);
  if (!fs.existsSync(file)) return { value: null, problem: `${PLAN_FILE} is missing` };
  try {
    return { value: JSON.parse(fs.readFileSync(file, 'utf8')), problem: null };
  } catch (error) {
    return { value: null, problem: `${PLAN_FILE} is not valid JSON: ${(error as Error).message}` };
  }
}

/** The note a person reads in the inbox: what each item will change and at what risk. */
export function specNote(change: string, itemId: string, plan: SpecPlan, raised: string[], warnings: string[]): string {
  const items = plan.items.map((item, i) => `${i + 1}. [${item.risk}] ${item.goal} (tasks ${item.tasks.join(', ')}; may change ${item.allow.join(', ')})`);
  return [
    `Spec "${change}", ${plan.items.length} item(s): ${items.join(' ')}`,
    ...raised.map((r) => `Risk ${r}.`),
    ...warnings,
    `Read it with: npm run harness -- spec show ${itemId}`,
  ].join(' ');
}

async function nextAfterSpec(
  ctx: HandlerContext,
  item: WorkItem,
  judgement: DevJudgement,
  subject: Subject | null,
  found: { plan: SpecPlan | null; raised: string[]; scenarios: Scenario[] },
  base: SpecBase,
): Promise<WorkItemEnvelope | null> {
  const now = ctx.now();
  const change = String(item.envelope.change);
  const scenarios = found.scenarios.map(({ name, text }) => ({ name, text }));
  if (isPassing(judgement.verdict) && subject && found.plan) {
    return specApprovalItem(item, subject, specNote(change, item.id, found.plan, found.raised, judgement.reasons), { plan: found.plan, scenarios, raised: found.raised, base: { ref: subject.commit, sha: subject.base } }, now);
  }
  const noPlan = { plan: null, scenarios: [], raised: [], base };
  if (judgement.verdict === 'BLOCKED') {
    return specApprovalItem(item, null, `The spec agent is blocked: ${judgement.reasons.join(' | ')}. To answer, reject this approval with --revise and your decision in --note.`, noPlan, now);
  }
  if (judgement.verdict === 'FAILED') {
    if ((await specAttempts(ctx.db, item.id)) <= MAX_REWORK_CYCLES) return specRetryItem(item, judgement.reasons, now);
    return specApprovalItem(item, null, `Tie-break: the specification failed ${MAX_REWORK_CYCLES + 1} times. Last reasons: ${judgement.reasons.join(' | ')}`, noPlan, now);
  }
  return null; // INFRA_FAILURE: nothing to hand off; the item stays failed and visible.
}

export async function handleSpec(ctx: HandlerContext, item: WorkItem, lease: Lease): Promise<void> {
  const actor = actorOf(ctx);
  const token = lease.fencingToken;
  const project = await requireProject(ctx.db, item.projectId);
  const { repo, defaultBranch } = project.profile;
  const settings = project.profile.spec ?? DEFAULT_SPEC_SETTINGS;
  const change = String(item.envelope.change);
  const bin = await locateOpenSpec();
  if (!bin) throw new Error('The OpenSpec CLI was not found: install it with "npm install -g @fission-ai/openspec" or set HARNESS_OPENSPEC_BIN in the env file.');
  await markRunning(ctx.db, item.id, token, ctx.now(), actor);

  const branch = `wp/${item.id}`;
  const worktree = workspaceDir(ctx, item.id);
  removeWorktree(repo, worktree, branch);
  const startRef = typeof item.envelope.base_ref === 'string' ? item.envelope.base_ref : defaultBranch;
  addWorktree(repo, worktree, { from: startRef, branch });
  await setBranch(ctx.db, item.id, token, branch, ctx.now());
  const root = fs.realpathSync.native(worktree);
  const startSha = headSha(root);
  const baseSha = typeof item.envelope.base_sha === 'string' ? item.envelope.base_sha : startSha;
  const changeDir = `openspec/changes/${change}`;
  const absChange = path.join(root, changeDir);
  if (!fs.existsSync(absChange)) await newChange(bin, root, change);
  // What the harness created (the change metadata, and openspec/config.yaml when the repository had
  // none) is part of the change; the agent must leave it as it is.
  const created = new Map(changedFiles(root).map((file) => [file, read(path.join(root, file))]));

  const check = validateCheck(bin, change);
  const { commands, allowedTools } = checkPermissions([check]);
  const writeAllow = [`${changeDir}/**`, PLAN_FILE];
  const request: RunRequest = {
    runId: await nextRunId(ctx.db, item.id),
    cwd: root,
    prompt: specPrompt(item, {
      change,
      validateCommand: commandLine(check),
      scopeAllow: project.profile.dev.scopeAllow,
      scopeDeny: project.profile.dev.scopeDeny,
      ...(project.profile.dev.maxDiffLines !== undefined ? { maxDiffLines: project.profile.dev.maxDiffLines } : {}),
      knowledge: await consult(ctx, project, item),
    }),
    appendSystemPrompt: projectContext(project.profile, root),
    model: ctx.model,
    effort: settings.effort,
    allowedTools,
    maxBudgetUsd: settings.budgetUsd,
    timeoutMs: settings.timeoutMinutes * 60_000,
    isolation: 'harness-only',
    rawDir: runsDir(ctx, item.id),
    guard: { root, writeAllow, writeDeny: [], commands, pathCommands: [], extraTools: DEFAULT_EXTRA_TOOLS },
    env: OPENSPEC_ENV,
  };

  const startedAt = ctx.now();
  ctx.log(`${item.id}: spec run started for "${change}" (effort ${request.effort}, budget USD ${request.maxBudgetUsd})`);
  const outcome = await withHeartbeat(ctx, lease, () => ctx.provider.run(request));
  const finishedAt = ctx.now();

  // Facts gathered by the harness: what was written, whether OpenSpec accepts it, whether the plan holds.
  const changed = changedFiles(root);
  const stray = changed.filter((file) => !matchesAny(file, writeAllow) && !created.has(file));
  const altered = [...created].filter(([file, content]) => !matchesAny(file, writeAllow) && read(path.join(root, file)) !== content).map(([file]) => file);
  const specs = specFiles(absChange);
  const missingFiles = [...['proposal.md', 'tasks.md'].filter((file) => !fs.existsSync(path.join(absChange, file))), ...(specs.length === 0 ? ['specs/<capability>/spec.md'] : [])];
  const validation = await validateChange(bin, root, change);
  const tasks = parseTasks(read(path.join(absChange, 'tasks.md')));
  const scenarios = specs.flatMap((file) => parseScenarios(read(path.join(absChange, file)), file));
  const planFile = readPlan(root);
  const checked = planFile.problem
    ? { plan: null, problems: [planFile.problem] }
    : checkPlan(planFile.value, { tasks, scenarios, scopeAllow: project.profile.dev.scopeAllow, scopeDeny: project.profile.dev.scopeDeny });
  const raised = checked.plan ? raiseRisks(checked.plan, tasks) : { plan: null, raised: [] };
  const computed = deriveSpecVerdict({ runStatus: outcome.status, envelope: outcome.envelope, outOfScope: [...stray, ...altered], missingFiles, validation, planProblems: checked.problems });

  await recordRun(ctx.db, {
    runId: request.runId,
    workItemId: item.id,
    leaseId: lease.leaseId,
    fencingToken: token,
    provider: ctx.provider.name,
    startedAt,
    finishedAt,
    notes: { verdict: computed.verdict, reasons: computed.reasons, change, changed, outOfScope: [...stray, ...altered], validation, plan: planFile.value, raised: raised.raised },
  }, request, outcome);

  // A timeout or a usage limit is not the spec's fault: another attempt, later, from a fresh worktree (WP-ADR-037).
  const decision = await retryOrClose(ctx, item, lease, computed, { usageLimit: outcome.status === 'usage_limit' });
  if (decision.scheduled) return;
  const judgement = decision.judgement;

  // The plan lives in the harness (the approval envelope and the run notes), never in the repository.
  fs.rmSync(path.join(root, PLAN_FILE), { force: true });
  let subject: Subject | null = null;
  if (isPassing(judgement.verdict)) {
    // A revision may change only the plan: then the approved files are the ones of the previous commit.
    const commit = changedFiles(root).length > 0 ? commitAll(root, `${item.id}: spec ${change}`) : startSha;
    subject = { repo, branch, base: baseSha, commit, diff_sha256: sha256(diffText(repo, baseSha, commit)) };
  }
  const base: SpecBase = { ref: typeof item.envelope.base_ref === 'string' ? item.envelope.base_ref : null, sha: typeof item.envelope.base_sha === 'string' ? item.envelope.base_sha : null };
  const followUp = await nextAfterSpec(ctx, item, judgement, subject, { plan: raised.plan, raised: raised.raised, scenarios }, base);

  await tx(ctx.db, async (client) => {
    await completeItem(client, item.id, token, {
      status: judgement.status,
      verdict: judgement.verdict,
      details: { reasons: judgement.reasons, branch, commit: subject?.commit ?? null, change, next: followUp ? `${followUp.type}:${followUp.id}` : null },
    }, ctx.now(), actor);
    if (followUp) await submit(client, followUp, ctx.now(), actor);
  });
  ctx.log(`${item.id}: spec ${judgement.verdict}${followUp ? ` -> ${followUp.type} ${followUp.id}` : ''}${judgement.reasons.length ? ` (${judgement.reasons.join('; ')})` : ''}`);
  if (subject) removeWorktree(repo, worktree);
}

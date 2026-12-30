// Command line of the harness. Run with: npm run harness -- <command>
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { API_PREFIX, apiToken, createApiServer, DEFAULT_API_PORT } from './api/server.ts';
import { decideApproval, decider, inbox, staleReason } from './approvals.ts';
import { composeBase, createBackup, restoreBackup, verifyBackup } from './backup.ts';
import { codeHostFor, queueQaForMergeRequest } from './codehost.ts';
import type { CodeHostProfile } from './codehost/types.ts';
import { pendingEvents, polledProjects, pollProject, processEvent, recentEvents, type PollResult } from './intake.ts';
import { createIntakeServer, DEFAULT_INTAKE_PORT } from './intake-server.ts';
import { defaultEnvFileContent, envFilePath, loadConfig, REPO_ROOT, type HarnessConfig } from './config.ts';
import { describeChannel, notifiersFor, readChannels } from './notify.ts';
import { listWorkers, requestStop, uncoveredRequirements, workerIds, workerState } from './workers.ts';
import { detectCapabilities, effectiveCapabilities } from './capabilities.ts';
import { migrate, requireCurrentSchema } from './db/migrate.ts';
import { createPool, type Pool } from './db/pool.ts';
import { formatReport, runDoctor } from './doctor.ts';
import { verifyChain, type Actor } from './events.ts';
import { existsAt, fileAt, filesAt, headSha } from './git.ts';
import type { HandlerContext } from './handlers/context.ts';
import { deliveryOf, knowledgeOf, newItemId, specTaskOf, ticketOf, type Subject } from './handlers/followups.ts';
import { entryStaleReason, knowledgeFor, proposeEntry } from './knowledge.ts';
import { keywordsOf } from './knowledge/consult.ts';
import { draftFileOf } from './knowledge/draft.ts';
import { DEFAULT_MAX_ENTRIES, describeTarget, targetOf as knowledgeTargetOf } from './knowledge/types.ts';
import { attachmentsPath, draftPath, draftStaleReason, issueOfApproval, knownTests, linkTestToIssue, proposeAgain, proposeFromFile, proposeFromQaItem, trackerFor, unlinkTest, type Proposed } from './tickets.ts';
import { percent, qaStats } from './qa/stats.ts';
import { applyRetention, evidenceRemoval, megabytes, planTotals, retentionPlan, type RetainedKind, type RetentionPlan } from './retention.ts';
import { trackerProfileProblems, type TrackerProfile } from './tracker/types.ts';
import { queueDelivery, verifyDelivery } from './delivery.ts';
import { changeNameFrom, isChangeName, PLAN_FILE, type SpecPlan } from './spec/plan.ts';
import { expireLeases } from './leases.ts';
import { addMuranoInventario, MV3_INVENTARIO } from './murano.ts';
import { initPilot } from './pilot.ts';
import { DEFAULT_SPEC_SETTINGS, requireProject, upsertProject } from './projects.ts';
import { registerProject, type Registration } from './register.ts';
import { changeEnvironmentPort, refreshBaseline, WINDOWS_DYNAMIC_PORTS } from './qa/resources.ts';
import { listNamespaces, NAMESPACE_STATUSES, pendingNamespaces, type NamespaceStatus } from './qa/test-data.ts';
import { ClaudeHeadlessProvider } from './provider/claude-headless.ts';
import { ComposeDeployAdapter } from './qa/deploy-compose.ts';
import { cancelDeployment, claimDeployment, expireDeploymentRequests, openDeployments, reportDeployment, type OpenDeployment } from './qa/deploy-manual.ts';
import { recoverLeases, recoverResource, resourceOverview } from './recovery.ts';
import { verifyEvidence } from './qa/evidence.ts';
import { K0lmenaSuiteAdapter } from './qa/suite-k0lmena.ts';
import { NodeTestSuiteAdapter } from './qa/suite-node-test.ts';
import { getWorkItem, listItems, releaseDueRetries, submit, type WorkItem } from './queue.ts';
import { changeQueueClass, queueClassFor, queueDev, queueQa } from './submit.ts';
import { formatSeconds, timingStats } from './timings.ts';
import { runWorker, WORKER_POOLS } from './worker.ts';

const USAGE = `Usage: npm run harness -- <command>

Setup
  init                       Create the env file outside the repository (an existing file is kept).
  doctor [--json]            Check this machine. Exit 0 = ready, 1 = something to install or run,
                             2 = a human action is pending, 3 = Node is not usable.
  db up | db migrate | db down
                             Start PostgreSQL and migrate / migrate only / stop (the volume is kept).
  pilot init [--suite k0lmena --k0lmenia <path to the k0lmenIA repository>] [--deploy manual]
                             Create the demo-app repository and its QA suite, and register them. The
                             suite is node:test (demo-qa) or, with --suite k0lmena, the same cases on
                             k0lmena (demo-qa-k0lmena), whose engine is copied from the HEAD commit of
                             the k0lmenIA repository the first time. Run it again to switch suites.
                             --deploy manual: a person deploys the environment by hand (WP-ADR-033),
                             a rehearsal of the manual flow; run it again without it to switch back.
  project add <profile.json> [--with <more.json,...>] [--set NAME=value ...] [--reset-base]
                             Register any project from its profile file (WP-ADR-044): its repository
                             (a local one, or one of a team mirrored into a clone of the harness), what
                             an agent must know, how to install and check it, and optionally its QA
                             suite and environment and its tracker. --with layers further files on top,
                             each replacing only the keys it names (a machine's own settings, kept
                             outside the repository). --set gives a value to a \${NAME} of the profile.
                             Run it again to refresh: the mirrored base (fast-forward only; --reset-base
                             replaces one with local commits, tagging its old head first), the failing
                             tests of the base and the pinned suite. A declared tracker is kept.
  project add mv3-inventario --source <path to the inventario repository> [--suite k0lmena --k0lmenia <path>]
                             [--upstream-ref <ref>] [--reset-base]
                             The profile shipped in profiles/mv3-inventario, with its QA environment
                             and its own disposable database. The source is only read; the mirrored ref
                             defaults to its refs/remotes/origin/development. The suite is node:test
                             (mv3-inventario-qa) or, with --suite k0lmena, the scenarios of
                             mv3-inventario-qa-k0lmena, whose engine is copied from the HEAD commit of
                             the k0lmenIA repository the first time.
  project refresh <id>       After a merge: point the QA environment's baseline at the head of the
                             default branch. Fast; it does not reinstall nor re-record failing tests.

Work
  submit spec --project <id> --request "<one sentence>" [--change <kebab-name>] [--class <name>] [--kb "<words>"]
                             An agent turns the request into an OpenSpec change and a plan of dev items,
                             each with its scope and risk. You approve it in the inbox; then the items
                             run one after another, each approved by you before the next (WP-ADR-028).
  spec show <id>             The specification and plan of a spec item, its approval or any item built on it.
  submit dev --project <id> --goal "<text>" [--risk R0..R3] [--allow a,b] [--deny a,b] [--reopen a,b] [--class <name>] [--kb "<words>"]
                             Queue a change for an agent. Checks and scope default to the project profile.
                             --reopen opens test files that fail on the base branch: their tests must
                             pass and their assertions may not drop. Forbidden zones never open.
  submit qa --project <id> --branch <name> --goal "<what the change is meant to do>" [--class <name>]
                             Queue QA for the head of an existing branch. The goal guides any rework.
  submit qa --project <id> --mr <number> [--goal "<text>"] [--class <name>]
                             Queue QA for a merge request of the project's code host, at the head the host
                             names; the goal defaults to its title. A newer head supersedes what is still
                             pending of the older one (WP-ADR-052).
  --class <name>             The queue class of what you submit: hotfix (P0), merge-request and smoke (P1),
                             regression and performance (P2), nightly and maintenance (P3), or the ones of
                             the project's profile. A worker takes the highest priority first, then the
                             oldest; everything handed off from an item keeps its class (WP-ADR-049).
  --kb "<words>"             What to search the project's knowledge base for when its agents start, instead
                             of the words the harness takes from the request or the goal (WP-ADR-050).
  prioritize <id> --class <name>
                             Move an item, and what came from it that is still open, to another class.
  times [--project <id>] [--days <n>] [--class <name>]
                             How long each stage takes (default: the last 30 days): the wait in the queue,
                             deployment, tests, restore, the wait for your decision. Median, 95th
                             percentile, longest and total, per project and kind of item.
  worker [--once | --until-idle] [--pools spec,dev,review,qa,delivery] [--id <id>] [--capabilities a,b] [--log-file <path>]
                             Process items. Without a mode it keeps polling until Ctrl+C. The id defaults
                             to HARNESS_WORKER_ID or <host>-worker; two workers never share one. It claims
                             only what this machine can do: git, docker (the service answers) and
                             provider:anthropic (Claude Code has a session), detected at start and every
                             5 minutes; --capabilities narrows that list, never widens it (WP-ADR-040).
  worker start [--count N] [--id <id>] [--pools ...] [--capabilities a,b]
                             Run N workers (default 1, at most 8) in the background, as <id>-1 ... <id>-N,
                             each logging to <data>/logs/<its id>-<date>.log (WP-ADR-026 and 035).
  worker stop [--id <id>]    Ask running workers, or only that one, to stop after their current item.
  worker status              Workers alive or stopped, what they are doing, and the notifications.
  notify test                Send a test notification through every channel of this machine (WP-ADR-027).
  notify channels            The channels of this machine and what each takes: the file, the ones of
                             HARNESS_NOTIFY and the ones of the file HARNESS_NOTIFY_FILE names
                             (webhook, command, windows; WP-ADR-054). Sends nothing, shows no address.
  status [<item id>]         Latest items, or the whole chain an item belongs to.

Person
  inbox                      Deployments waiting for an operator, and approvals waiting for you.
  approve <id> [--note "<text>"] [--delegated-to <agent>]
  reject <id> --note "<text>" [--delegated-to <agent>] [--revise]
                             --delegated-to records that an agent decided on the person's behalf;
                             it needs --note. --revise, on a spec: ask for a new version with the note.
                             On a project that mirrors a team's branch (WP-ADR-032), approving a change
                             queues its delivery: replayed on the base as harness/<id>, checked and
                             tested again. Approving the delivery prints the push for you to run.
  deliver <approval id>      Deliver a change approved earlier (before WP-ADR-032, or on a newer base).
  delivery verify <approval id>
                             Check that the pushed branch holds exactly the approved commit, as the
                             upstream source shows it, and record the result.

Product bugs in the team's tracker (WP-ADR-031)
  project tracker <id> [--redmine <url> | --jira <url>] --project <identifier or key> --issue-type <id>
                       [--module <name>] [--secret <NAME>] [--user <account>] [--deployment cloud|datacenter]
  project tracker <id> [--none]
                             Where a project registers its product bugs; without options, show it. The
                             server is only read to check the project and the issue type. The credential
                             comes from a file the env file names: HARNESS_REDMINE_KEY_FILE for Redmine,
                             HARNESS_SECRET_JIRA_API_TOKEN_FILE for Jira, or HARNESS_SECRET_<NAME>_FILE
                             with --secret. Jira Cloud also needs --user, the account of the token; Jira
                             Data Center takes a personal access token on its own (WP-ADR-051).
  ticket propose <QA item id> [--test "<name>"]
                             Draft one ticket for the failed tests of a finished QA run whose cause is
                             the product (or for the one you name), with the team's template, and leave
                             it in the inbox. A QA run of the base branch does this on its own, once per
                             run. Nothing is sent until you approve it.
  ticket propose <approval id>
                             You edited the draft: propose it as it reads now. The approval of the old
                             text no longer applies.
  ticket propose --project <id> --file <draft> [--attach a,b]
                             A finding you wrote yourself, as "Subject:", "Priority:", a blank line and
                             the description.
  ticket status <approval id>
                             The issue an approved ticket became, and its status in the tracker now.
                             Approving a ticket creates the issue exactly as proposed, unless one with
                             the same subject exists. The harness never edits nor closes an issue.

Expected failures and unstable tests (WP-ADR-056)
  ticket link <project> --test "<name>" --issue <id> [--note "<text>"]
                             Say that an open issue of the tracker explains a failing test. A test whose
                             ticket the harness created is linked on its own. While the issue is open
                             and the smoke of the run passes, a run that fails that test ends
                             PASSED_WITH_WARNINGS instead of FAILED, and says so.
  ticket unlink <project> --test "<name>" --note "<why>"
                             Take a link back: the failure counts again.
  ticket known <project>     The tests that have a ticket, and what the tracker says of each one now.
  qa stats [--project <id>] [--days 30]
                             Test failure rate, flaky test rate and rework rate, with the tests that
                             passed only on a retry and the ones excused by an open ticket.

Code host of a project (WP-ADR-052; optional, declared in its profile as "codeHost")
  codehost check <project>   Ask the host, reading only: whose token it is and which project it sees, and
                             what the harness will and will not write there.
  codehost mr <project> <number>
                             What the host says of a merge request now: its head, its files, and the jobs
                             of that commit. Nothing is queued.

Merge requests that get their QA on their own (WP-ADR-053; a project takes part with "codeHost.intake")
  intake serve [--port 45810] [--host 127.0.0.1] [--poll-minutes <n>]
                             Take the events a code host sends (its webhooks) at /hooks/<kind>/<project id>.
                             An event must prove it knows the secret of its project; the harness then asks
                             the host for the merge request and queues QA of its head. --poll-minutes also
                             asks the hosts on a schedule, for a machine they cannot reach.
  intake poll [--project <id>]
                             Ask the hosts once, now, for their open merge requests.
  intake status [--project <id>]
                             The latest events, and what was done about each.
  intake process [<event>]   Act on events taken in and not looked at yet, or try one again.

Knowledge base of a project (WP-ADR-050; optional, declared in its profile as "knowledge")
  knowledge check <project>  Ask the base, reading only: that it answers and offers what the profile names.
  knowledge search <project> "<a goal or some words>" [--exact]
                             What an agent would be shown for that goal. --exact searches the words as
                             given, like --kb; without it the harness picks the words, as it does for an item.
  knowledge propose <approval id>
                             Draft the entry of a change you approved, or propose again a draft you
                             edited. Approving a change that closes does this on its own. Nothing is
                             written to the base until you approve the draft, exactly as it reads then.

Operator (QA environments a person deploys, WP-ADR-033; the inbox lists their requests)
  deploy claim <request id>  Reserve the environment for this deployment and print its steps. Refused,
                             and left waiting, while another deployment holds the environment.
  deploy done <request id> --commit <sha> [--note "<text>"] [--log <file>]
                             Report the deployment. The harness checks readiness and /version itself:
                             the commit reported there is MACHINE_VERIFIED, your word alone is
                             OPERATOR_ATTESTED, and any mismatch blocks QA.
  deploy failed <request id> --note "<what happened>" [--log <file>]
                             The deployment could not be done. A failed restore quarantines the environment.
  deploy cancel <request id> --note "<why>"
                             Only before it is claimed, and never a restore: its QA ends BLOCKED.

Recovery (WP-ADR-036)
  resource status [<id>]     QA environments: status, baseline, open lease and the latest note (why one
                             is quarantined, who recovered it).
  resource recover <id> [--commit <sha>] [--note "<text>"] [--force]
                             Bring a quarantined environment back: the harness deploys its baseline again
                             (Compose) and verifies it; for one a person deploys, restore it by its
                             runbook and give --commit. Test data a run left unverified is cleaned and
                             verified again with the project's own commands. AVAILABLE only if all of it
                             is verified; --force releases it on your word, and needs --note with what
                             you checked.
  data list [--resource <id>] [--item <id>] [--status open|clean|dirty|unverified|written_off]
                             The data space of each QA run (WP-ADR-055): the name its test data carries
                             (QA_NAMESPACE) and what the project's verification said when the run ended.
  resource port <id> <port>  Move an environment the harness deploys to another host port, below the
                             Windows dynamic range (49152–65535), when it is not in use (WP-ADR-039).
  lease recover <lease id> | --worker <id>  --note "<what you checked>"
                             Recover the expired leases of a worker that died and is not coming back with
                             the same id: its items go back to the queue, its environment to quarantine.
                             Refused while that worker reports itself alive.

Move and backup (WP-ADR-025)
  backup <folder>            Dump the database and copy the data directory into a new folder there.
                             Refused while a worker holds a lease.
  backup verify <backup>     Recompute the hashes of a backup against its manifest.
  restore <backup>           Restore into the database and data directory of the current env file
                             (HARNESS_ENV_FILE), both empty; relocate paths; then verify everything.

Control (WP-ADR-047)
  serve [--port <n>] [--read-only]
                             The screen of the harness and its HTTP API, on this machine only (default
                             port 45800): what waits for your decision, the pool, workers, environments
                             and what happened. From it you approve and reject, report a deployment,
                             queue work and ask workers to stop, by the same rules as these commands.
                             Every call needs the token kept next to the env file. --read-only shows
                             everything and takes no action.

Retention (WP-ADR-058; a project sets its days in its profile as "retention")
  retention plan [--project <id>]
                             What is past the days its project keeps it: evidence packages (90 days by
                             default), agent run logs and worker log files (180). It only reads. The
                             clock of an item starts when its whole chain is closed.
  retention apply [--project <id>] --yes
                             Remove exactly that, in your name. Nothing is ever removed on its own. The
                             event ledger, the database and the hash of every evidence file stay.

Integrity
  events verify              Recompute the hash chain of the event ledger.
  evidence verify <item id>  Recompute the hashes of a QA evidence package.
  sweep                      Expire leases past their deadline, cancel deployment requests nobody
                             claimed in time, put back in the queue the retries that are due
                             (WP-ADR-037), and list them. A running worker does all this on its own.`;

const option = (args: string[], name: string): string | undefined => {
  const index = args.indexOf(name);
  return index >= 0 ? args[index + 1] : undefined;
};
const list = (value: string | undefined): string[] | undefined => value?.split(',').map((v) => v.trim()).filter(Boolean);
const person = (): Actor => ({ kind: 'human', id: os.userInfo().username });

function init(): number {
  const file = envFilePath();
  if (fs.existsSync(file)) {
    console.log(`Env file already exists, left unchanged: ${file}`);
    return 0;
  }
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, defaultEnvFileContent(), { encoding: 'utf8', mode: 0o600 });
  console.log(`Created ${file} with a random database password and the default data directory.`);
  return 0;
}

function compose(config: HarnessConfig, args: string[]): number {
  const result = spawnSync('docker', [...composeBase(config), ...args], { stdio: 'inherit', windowsHide: true });
  if (result.error) throw result.error;
  return result.status ?? 1;
}

/** Commands that bring the database up to date themselves, or must work on one that is behind. */
const WORKS_ON_ANY_SCHEMA = new Set(['db', 'pilot', 'project', 'backup', 'restore']);
let schemaMustBeCurrent = false;

async function withPool<T>(config: HarnessConfig, work: (pool: Pool) => Promise<T>, max = 4): Promise<T> {
  const pool = createPool(config.databaseUrl, max);
  try {
    if (schemaMustBeCurrent) await requireCurrentSchema(pool);
    return await work(pool);
  } finally {
    await pool.end();
  }
}

async function submitDev(pool: Pool, args: string[]): Promise<number> {
  const projectId = option(args, '--project');
  const goal = option(args, '--goal');
  if (!projectId || !goal) throw new Error('submit dev needs --project and --goal.');
  const risk = option(args, '--risk');
  const queueClass = option(args, '--class');
  const knowledgeQuery = option(args, '--kb');
  // --allow narrows the scope; --deny adds to the profile's denials, never replaces them (forbidden zones stay closed).
  const queued = await queueDev(pool, { projectId, goal, ...(risk ? { risk } : {}), ...(queueClass ? { queueClass } : {}), ...(knowledgeQuery ? { knowledgeQuery } : {}), allow: list(option(args, '--allow')) ?? [], deny: list(option(args, '--deny')) ?? [], reopen: list(option(args, '--reopen')) ?? [] }, new Date(), person());
  console.log(`Queued ${queued.id} (dev, ${queued.risk}, ${queued.queueClass.name} ${queued.queueClass.priority}) for ${projectId}. Run: npm run harness -- worker --until-idle`);
  if (queued.reopened.length > 0) console.log(`Reopened (their tests must pass now, assertions may not drop): ${queued.reopened.join(', ')}`);
  return 0;
}

async function submitSpec(pool: Pool, args: string[]): Promise<number> {
  const projectId = option(args, '--project');
  const request = option(args, '--request');
  if (!projectId || !request?.trim()) throw new Error('submit spec needs --project and --request.');
  const project = await requireProject(pool, projectId);
  const { repo, defaultBranch } = project.profile;
  const taken = (name: string): boolean => existsAt(repo, defaultBranch, `openspec/changes/${name}`);
  const explicit = option(args, '--change');
  if (explicit !== undefined && !isChangeName(explicit)) throw new Error('--change must be kebab-case (lowercase letters, digits and hyphens), at most 50 characters.');
  if (explicit !== undefined && taken(explicit)) throw new Error(`The change ${explicit} already exists on ${defaultBranch}.`);
  const change = explicit ?? changeNameFrom(request, taken);
  const settings = project.profile.spec ?? DEFAULT_SPEC_SETTINGS;
  const queueClass = queueClassFor(project, option(args, '--class'));
  const now = new Date();
  const id = newItemId(now);
  await submit(pool, {
    id,
    type: 'spec',
    pool: 'spec',
    project_id: projectId,
    // Writing a specification changes no behavior; each dev item carries the risk of its own change.
    risk: 'R0',
    priority: queueClass.priority,
    queue_class: queueClass.name,
    idempotency_key: `${projectId}:spec:${id}`,
    goal: request.trim(),
    inputs: [{ kind: 'request', text: request.trim() }, { kind: 'branch', ref: defaultBranch, sha: headSha(repo, defaultBranch) }],
    scope: { allow: [`openspec/changes/${change}/**`, PLAN_FILE] },
    requires: ['provider:anthropic', 'git'],
    deliverable: { kind: 'spec' },
    budget: { minutes_max: settings.timeoutMinutes, on_exceed: 'abort', usd_max: settings.budgetUsd },
    change,
    request: request.trim(),
    ...(option(args, '--kb')?.trim() ? { knowledge_query: option(args, '--kb')!.trim() } : {}),
  }, now, person());
  console.log(`Queued ${id} (spec "${change}") for ${projectId}. The inbox gets it when the specification is ready.`);
  return 0;
}

/** The approval of the specification an item belongs to: the item itself, its spec's approval, or the one its dev item names. */
async function specApprovalOf(pool: Pool, item: WorkItem): Promise<{ approval: WorkItem | null; spec: WorkItem | null }> {
  if (item.type === 'approval' && item.envelope.approves === 'spec') return { approval: item, spec: item.parentId ? await getWorkItem(pool, item.parentId) : null };
  const task = specTaskOf(item);
  if (task) return specApprovalOf(pool, (await getWorkItem(pool, task.approval_id))!);
  if (item.type === 'spec') {
    const { rows } = await pool.query<{ id: string }>("SELECT id FROM work_items WHERE parent_id = $1 AND type = 'approval'", [item.id]);
    return { approval: rows[0] ? await getWorkItem(pool, rows[0].id) : null, spec: item };
  }
  throw new Error(`${item.id} is not part of a specification.`);
}

async function specShow(pool: Pool, args: string[]): Promise<number> {
  const id = args[0];
  if (!id) throw new Error('spec show needs an item id.');
  const item = await getWorkItem(pool, id);
  if (!item) throw new Error(`No item ${id}.`);
  const { approval, spec } = await specApprovalOf(pool, item);
  const subject = (approval?.envelope.subject ?? null) as Subject | null;
  const change = String(approval?.envelope.change ?? spec?.envelope.change ?? '');
  console.log(`Request: ${String((approval ?? spec)?.envelope.request ?? '')}`);
  if (!approval) {
    console.log(`The specification "${change}" is not ready yet (${spec?.status ?? 'unknown'}${spec?.verdict ? ` ${spec.verdict}` : ''}). See: npm run harness -- status ${id}`);
    return 0;
  }
  console.log(`Approval: ${approval.id} (${approval.status}${approval.verdict ? ` ${approval.verdict}` : ''})`);
  if (!subject) {
    console.log(`No specification to show: ${String(approval.envelope.note ?? '')}`);
    return 0;
  }
  const folder = `openspec/changes/${change}`;
  console.log(`Change: ${folder} at ${subject.commit.slice(0, 12)} on ${subject.branch}\n`);
  const files = filesAt(subject.repo, subject.commit, folder).filter((file) => file.endsWith('.md'));
  const order = (file: string): number => ['proposal.md', 'design.md', 'tasks.md'].findIndex((name) => file.endsWith(`/${name}`)) + 1 || 4;
  for (const file of files.sort((a, b) => order(a) - order(b) || a.localeCompare(b))) {
    console.log(`===== ${file.slice(folder.length + 1)}\n${fileAt(subject.repo, subject.commit, file) ?? ''}\n`);
  }
  const plan = approval.envelope.plan as SpecPlan | null;
  if (plan) {
    console.log('===== Plan: dev items, one after another');
    plan.items.forEach((planned, index) => {
      console.log(`${index + 1}. [${planned.risk}] ${planned.goal}`);
      console.log(`   tasks ${planned.tasks.join(', ')}; may change ${planned.allow.join(', ')}`);
      console.log(`   scenarios: ${planned.scenarios.join(' | ')}`);
    });
    for (const raised of (approval.envelope.raised as string[] | undefined) ?? []) console.log(`Risk ${raised}.`);
  }
  return 0;
}

async function submitQa(pool: Pool, args: string[]): Promise<number> {
  const projectId = option(args, '--project');
  const goal = option(args, '--goal');
  const queueClass = option(args, '--class');
  const mergeRequest = option(args, '--mr');
  if (mergeRequest !== undefined) {
    if (!projectId) throw new Error('submit qa --mr <number> needs --project.');
    if (option(args, '--branch')) throw new Error('submit qa takes --mr <number> or --branch <name>, not both.');
    const queued = await queueQaForMergeRequest(pool, { projectId, iid: Number(mergeRequest.replace(/^!/, '')), ...(goal ? { goal } : {}), ...(queueClass ? { queueClass } : {}) }, new Date(), person());
    const { mergeRequest: found } = queued;
    console.log(`Merge request !${found.iid}: ${found.title} (${found.sourceBranch} into ${found.targetBranch}${found.draft ? ', draft' : ''}).`);
    console.log(queued.created
      ? `Queued ${queued.id} (qa, ${queued.queueClass.name} ${queued.queueClass.priority}) for its head ${queued.commit.slice(0, 12)}, kept here as ${queued.branch}.`
      : `Its head ${queued.commit.slice(0, 12)} is already queued for QA with this suite: ${queued.id}.`);
    if (queued.superseded.length > 0) console.log(`It supersedes what was still pending of an older head: ${queued.superseded.join(', ')}.`);
    return 0;
  }
  const branch = option(args, '--branch');
  // Without the intent of the change, a rework can only guess it (and did, from the branch name).
  if (!projectId || !branch || !goal) throw new Error('submit qa needs --project, --branch and --goal (or --mr <number>, for a merge request of the project\'s code host).');
  const queued = await queueQa(pool, { projectId, branch, goal, ...(queueClass ? { queueClass } : {}) }, new Date(), person());
  if (!queued.created) {
    console.log(`${branch} at ${queued.commit.slice(0, 12)} is already queued for QA with this suite: ${queued.id}.`);
    return 0;
  }
  console.log(`Queued ${queued.id} (qa, ${queued.queueClass.name} ${queued.queueClass.priority}) for ${branch} at ${queued.commit.slice(0, 12)}.`);
  if (queued.superseded.length > 0) console.log(`It supersedes what was still pending of ${branch} at an older commit: ${queued.superseded.join(', ')}.`);
  return 0;
}

async function prioritize(pool: Pool, args: string[]): Promise<number> {
  const id = args.find((arg, index) => !arg.startsWith('--') && args[index - 1] !== '--class');
  const asked = option(args, '--class');
  if (!id || !asked) throw new Error('prioritize needs the id of an item and --class <name>.');
  const { queueClass, changed } = await changeQueueClass(pool, id, asked, new Date(), person());
  console.log(`Now ${queueClass.name} (${queueClass.priority}): ${changed.join(', ')}.`);
  return 0;
}

async function times(pool: Pool, args: string[]): Promise<number> {
  const days = Number(option(args, '--days') ?? 30);
  if (!Number.isFinite(days) || days <= 0) throw new Error('--days is a number of days, greater than 0.');
  const projectId = option(args, '--project');
  const queueClass = option(args, '--class');
  const stats = await timingStats(pool, { since: new Date(Date.now() - days * 86_400_000), ...(projectId ? { projectId } : {}), ...(queueClass ? { queueClass } : {}) });
  if (stats.length === 0) {
    console.log(`No stage was timed in the last ${days} day(s)${projectId ? ` for ${projectId}` : ''}.`);
    return 0;
  }
  let group = '';
  for (const row of stats) {
    const title = `${row.projectId}, ${row.itemType} items`;
    if (title !== group) {
      group = title;
      console.log(`
${title} (last ${days} day(s)${queueClass ? `, class ${queueClass}` : ''})`);
      console.log(`  ${'stage'.padEnd(24)}${'times'.padStart(6)}${'median'.padStart(14)}${'p95'.padStart(14)}${'longest'.padStart(14)}${'in all'.padStart(14)}`);
    }
    console.log(`  ${row.stage.padEnd(24)}${String(row.runs).padStart(6)}${formatSeconds(row.median).padStart(14)}${formatSeconds(row.p95).padStart(14)}${formatSeconds(row.max).padStart(14)}${formatSeconds(row.total).padStart(14)}`);
  }
  return 0;
}

async function lastCompletion(pool: Pool, itemId: string): Promise<Record<string, unknown> | null> {
  const { rows } = await pool.query<{ payload: Record<string, unknown> }>("SELECT payload FROM events WHERE work_item_id = $1 AND type = 'work_item.completed' ORDER BY seq DESC LIMIT 1", [itemId]);
  return rows[0]?.payload ?? null;
}

async function rootOf(pool: Pool, item: WorkItem): Promise<WorkItem> {
  let current = item;
  while (current.parentId) current = (await getWorkItem(pool, current.parentId))!;
  return current;
}

async function status(pool: Pool, args: string[]): Promise<number> {
  const id = args[0];
  if (!id) {
    const items = await listItems(pool, { limit: 30 });
    console.table(items.map((i) => ({ id: i.id, type: i.type, pool: i.pool, status: i.status, verdict: i.verdict ?? '', parent: i.parentId ?? '', project: i.projectId, updated: i.updatedAt.toISOString().slice(0, 19) })));
    return 0;
  }
  const item = await getWorkItem(pool, id);
  if (!item) throw new Error(`No item ${id}.`);
  const root = await rootOf(pool, item);
  const chain = await listItems(pool, { rootId: root.id });
  const depth = new Map<string, number>([[root.id, 0]]);
  console.log(`Goal: ${root.envelope.goal}\n`);
  for (const step of chain) {
    const level = step.parentId ? (depth.get(step.parentId) ?? 0) + 1 : 0;
    depth.set(step.id, level);
    const done = await lastCompletion(pool, step.id);
    const retry = step.status === 'retry_scheduled' && step.retryAt ? ` (attempt ${step.attempts} failed; next at ${at(step.retryAt)} UTC)` : '';
    console.log(`${'  '.repeat(level)}${step.type.padEnd(8)} ${step.id}  ${step.status}${retry}${step.verdict ? ` ${step.verdict}` : ''}${step.branch ? `  [${step.branch}]` : ''}`);
    const reasons = Array.isArray(done?.reasons) ? (done.reasons as string[]) : [];
    for (const reason of reasons.slice(0, 5)) console.log(`${'  '.repeat(level)}         - ${reason.split('\n')[0]}`);
    if (step.type === 'approval' && typeof step.envelope.note === 'string') console.log(`${'  '.repeat(level)}         note: ${step.envelope.note}`);
    if (typeof done?.issue === 'string') console.log(`${'  '.repeat(level)}         ticket: ${done.issue}${typeof done.issue_url === 'string' ? ` (${done.issue_url})` : ''}`);
    if (typeof done?.entry === 'string') console.log(`${'  '.repeat(level)}         knowledge base entry: ${done.entry}`);
  }
  return 0;
}

const at = (date: Date): string => date.toISOString().slice(0, 16).replace('T', ' ');

function showDeployments(deployments: OpenDeployment[]): void {
  console.log('Deployments for an operator (WP-ADR-033)\n');
  for (const { item, ask, claimedBy, until, overdue } of deployments) {
    const verb = ask.purpose === 'candidate' ? 'deploy' : 'restore';
    console.log(`${item.id}  ${item.projectId}  ${verb} ${ask.commit.slice(0, 12)} on ${ask.resource_id} (${ask.url}), for QA ${ask.qa_item}`);
    if (claimedBy) {
      console.log(`  claimed by ${claimedBy} until ${until ? at(until) : '?'} UTC${overdue ? ' (OVERDUE)' : ''}`);
      console.log(`  report it: npm run harness -- deploy done ${item.id} --commit <sha>   or   deploy failed ${item.id} --note "<what happened>"`);
    } else {
      console.log(`  waiting for an operator${ask.purpose === 'candidate' ? ` until ${at(new Date(ask.expires_at))} UTC` : '; the environment stays reserved for it'}`);
      console.log(`  claim it: npm run harness -- deploy claim ${item.id}`);
    }
    console.log(`  steps: ${path.join(ask.package_dir, 'deployment-steps.md')}\n`);
  }
}

async function showInbox(pool: Pool): Promise<number> {
  const deployments = await openDeployments(pool);
  const items = await inbox(pool);
  if (deployments.length + items.length === 0) {
    console.log('Nothing waiting for you.');
    return 0;
  }
  if (deployments.length > 0) showDeployments(deployments);
  if (items.length === 0) return 0;
  if (deployments.length > 0) console.log('Approvals\n');
  for (const item of items) {
    const subject = item.envelope.subject as Subject | null;
    const plan = (item.envelope.plan ?? null) as SpecPlan | null;
    const task = specTaskOf(item);
    const delivery = deliveryOf(item);
    const ticket = ticketOf(item);
    const knowledge = knowledgeOf(item);
    console.log(`${item.id}  ${item.projectId}  ${item.createdAt.toISOString().slice(0, 19)}`);
    console.log(`  goal: ${item.envelope.goal}`);
    if (item.envelope.approves === 'spec') {
      console.log(`  spec: ${String(item.envelope.change)}${plan ? `, ${plan.items.length} item(s) to run one after another` : ''}`);
      plan?.items.forEach((planned, index) => console.log(`    ${index + 1}. [${planned.risk}] ${planned.goal} (may change ${planned.allow.join(', ')})`));
      if (subject) console.log(`  read it: npm run harness -- spec show ${item.id}`);
      console.log(`  ${subject ? 'approve to start item 1; ' : ''}reject with --revise --note "<changes>" for a new version`);
    } else if (item.envelope.approves === 'suite' && subject) {
      const repo = subject.repo.replace(/\\/g, '/');
      console.log(`  suite change (WP-ADR-041): ${subject.branch} at ${subject.commit.slice(0, 12)}, from the pinned ${subject.base.slice(0, 12)}, in ${repo}`);
      console.log(`  read it: git -C "${repo}" diff ${subject.base.slice(0, 12)} ${subject.commit.slice(0, 12)}`);
      console.log('  approving pins this version of the suite, then asks you about the change it let QA judge');
    } else if (ticket) {
      const files = ticket.attachments.length > 0 ? `, attaching ${ticket.attachments.join(', ')}` : ', no attachments';
      console.log(`  ticket (A4): ${ticket.tracker.kind} ${ticket.tracker.url}, project ${ticket.tracker.project}, priority ${ticket.priority}${files}`);
      console.log(`  read it: ${draftPath(ticket).replace(/\\/g, '/')}   (draft ${ticket.draft_sha256.slice(0, 12)})`);
      console.log(`  approving creates the issue exactly as proposed, unless one with the same subject exists; if you edit the draft, propose it again: npm run harness -- ticket propose ${item.id}`);
    } else if (knowledge) {
      console.log(`  knowledge base entry (A4): ${describeTarget(knowledge.target)}, for the change approved in ${knowledge.source}`);
      console.log(`  read it: ${draftFileOf(knowledge.dir, knowledge.target.kind).replace(/\\/g, '/')}   (draft ${knowledge.draft_sha256.slice(0, 12)})`);
      console.log(`  approving ${knowledge.target.kind === 'files' ? 'writes the entry' : `calls ${knowledge.target.tool}`} exactly as proposed; if you edit the draft, propose it again: npm run harness -- knowledge propose ${item.id}`);
    } else if (delivery && subject) {
      console.log(`  delivery (A4): ${subject.branch} at ${subject.commit.slice(0, 12)}, ${delivery.replayed.length} commit(s) of ${delivery.approval_id} replayed on ${delivery.target} at ${delivery.base.slice(0, 12)}`);
      console.log(`  approving prints the push to ${delivery.push_url}, as a draft merge request into ${delivery.target}`);
      if (delivery.upstream_ahead) console.log(`  the team's branch was already at ${delivery.upstream_ahead.slice(0, 12)} when this was built`);
    } else {
      if (task) console.log(`  spec: ${task.change}, item ${task.index + 1} of ${task.total}${task.index + 1 < task.total ? '; approving it starts the next item' : ''}`);
      if (subject) console.log(`  change: ${subject.branch} at ${subject.commit.slice(0, 12)} (base ${subject.base.slice(0, 12)})`);
    }
    console.log(`  note: ${String(item.envelope.note ?? '')}\n`);
  }
  console.log('Decide with: npm run harness -- approve <id>   or   reject <id> --note "<why>"');
  return 0;
}

async function decide(config: HarnessConfig, pool: Pool, args: string[], decision: 'approved' | 'rejected'): Promise<number> {
  const id = args[0];
  const note = option(args, '--note');
  if (!id) throw new Error(`${decision === 'approved' ? 'approve' : 'reject'} needs an item id.`);
  if (decision === 'rejected' && !note) throw new Error('reject needs --note with the reason.');
  const result = await decideApproval(pool, id, decision, decider(option(args, '--delegated-to'), note, os.userInfo().username), note, new Date(), { revise: args.includes('--revise'), dataDir: config.dataDir });
  console.log(`${id}: ${decision}${result.subjectHash ? ` (subject ${result.subjectHash.slice(0, 12)})` : ''}.`);
  if (result.mergeCommand) console.log(`The harness does not merge. To merge, run:\n  ${result.mergeCommand}`);
  if (result.push) {
    console.log(`The harness does not push. To deliver it as a draft merge request, run with your own credentials:\n  ${result.push.line}`);
    console.log(`Then check it: npm run harness -- delivery verify ${id}`);
  }
  for (const queued of result.queued) console.log(`Queued ${queued.id}: ${queued.description}`);
  for (const notice of result.notices) console.log(notice);
  return 0;
}

function showRegistration(result: Registration): void {
  const { profile } = result;
  console.log(`Registered ${result.id} at ${result.baseSha.slice(0, 12)} (${profile.defaultBranch}) in ${result.repo.replace(/\\/g, '/')}.`);
  if (profile.upstream) console.log(`Its base branch mirrors ${profile.upstream.ref} of ${profile.upstream.source.replace(/\\/g, '/')}: approved changes are delivered, never merged here.`);
  if (profile.qa) console.log(`QA: ${profile.qa.suite.kind} suite pinned at ${profile.qa.suite.ref.slice(0, 12)}; environment ${profile.qa.environment.resourceId}, deployed by ${profile.qa.environment.manual ? 'a person (deploy claim / deploy done)' : 'the harness with Docker Compose'}.`);
  else console.log('It declares no QA: its changes go from review to you.');
  console.log(profile.tracker ? `Product bugs: ${profile.tracker.kind} ${profile.tracker.url}, project ${profile.tracker.project}.` : 'It declares no tracker: its findings stay in the harness.');
  if (profile.codeHost) console.log(`Code host: ${profile.codeHost.kind} ${profile.codeHost.url}, project ${profile.codeHost.project}. ${writesOnMergeRequests(profile.codeHost)} Check it with: npm run harness -- codehost check ${result.id}`);
  if (profile.knowledge) {
    const target = knowledgeTargetOf(profile.knowledge);
    console.log(`Knowledge base: ${profile.knowledge.kind === 'files' ? profile.knowledge.dir.replace(/\\/g, '/') : profile.knowledge.url}, read when an agent starts an item; ${target ? `an approved change gets the draft of its entry for ${describeTarget(target)}` : 'only read'}. Check it with: npm run harness -- knowledge check ${result.id}`);
  }
  if (result.baselineFailures.length > 0) {
    console.log(`Failing tests on the base branch, kept as the baseline (${result.baselineFailures.length}):`);
    for (const failure of result.baselineFailures) console.log(`  - ${failure}`);
  }
}

function showProposed(proposed: Proposed): void {
  const { ticket } = proposed;
  if (!proposed.created) {
    console.log(`That draft was already proposed as ${proposed.id}: nothing changed in it since.`);
    return;
  }
  console.log(`Queued ${proposed.id}: the draft of a ticket for ${ticket.tracker.kind} (project ${ticket.tracker.project}), waiting for you in the inbox.`);
  console.log(`  subject: ${ticket.subject}`);
  console.log(`  read it: ${draftPath(ticket).replace(/\\/g, '/')}   (draft ${ticket.draft_sha256.slice(0, 12)})`);
  if (ticket.attachments.length > 0) console.log(`  attachments: ${attachmentsPath(ticket).replace(/\\/g, '/')} (${ticket.attachments.join(', ')})`);
  console.log('Nothing is sent until you approve it.');
}

/** ticket propose: the draft of a failed QA test, a draft the person edited, or one the person wrote. */
async function ticketPropose(config: HarnessConfig, pool: Pool, args: string[]): Promise<number> {
  const now = new Date();
  const file = option(args, '--file');
  if (file) {
    const projectId = option(args, '--project');
    if (!projectId) throw new Error('ticket propose --file <draft> needs --project <id>.');
    showProposed(await proposeFromFile(pool, config.dataDir, projectId, path.resolve(file), (list(option(args, '--attach')) ?? []).map((entry) => path.resolve(entry)), now, person()));
    return 0;
  }
  const id = args[0];
  if (!id || id.startsWith('--')) throw new Error('ticket propose needs the id of a QA item or of a ticket approval, or --project <id> --file <draft>.');
  const item = await getWorkItem(pool, id);
  if (!item) throw new Error(`No item ${id}.`);
  showProposed(item.type === 'qa' ? await proposeFromQaItem(pool, config.dataDir, id, option(args, '--test'), now, person()) : await proposeAgain(pool, id, now, person()));
  return 0;
}

const writesOnMergeRequests = (profile: CodeHostProfile): string =>
  (profile.feedback === 'comment' ? 'After each QA run of a merge request, its verdict is written there as one comment.' : 'Nothing is ever written there: the verdict of a QA run stays in the harness (set "feedback": "comment" in the profile to publish it).');

/** codehost check: the code host of a project, asked without writing anything. */
async function codeHostCheck(pool: Pool, args: string[]): Promise<number> {
  const id = args[0];
  if (!id || id.startsWith('--')) throw new Error('codehost check needs a project id.');
  const profile = (await requireProject(pool, id)).profile.codeHost;
  if (!profile) {
    console.log(`Project ${id} declares no code host: QA is asked for by branch, and nothing is read from or written to a server.`);
    return 0;
  }
  const probe = await codeHostFor(profile).probe();
  console.log(`Project ${id}, code host (${profile.kind}): ${probe.project.name} (${probe.project.id}) at ${probe.project.url || profile.url}, read with the token of ${probe.user}.`);
  console.log(writesOnMergeRequests(profile));
  console.log(profile.artifacts ? `The artifacts of these CI jobs join the evidence of a merge request's QA: ${profile.artifacts.jobs.join(', ')}.` : 'No CI artifacts are kept with the evidence.');
  return 0;
}

/** codehost mr: what the host says of a merge request now. Reads only. */
async function codeHostMergeRequest(pool: Pool, args: string[]): Promise<number> {
  const [id, number] = args.filter((arg) => !arg.startsWith('--'));
  const iid = Number((number ?? '').replace(/^!/, ''));
  if (!id || !Number.isInteger(iid) || iid <= 0) throw new Error('codehost mr needs a project id and the number of a merge request.');
  const profile = (await requireProject(pool, id)).profile.codeHost;
  if (!profile) throw new Error(`Project ${id} declares no code host.`);
  const host = codeHostFor(profile);
  const found = await host.mergeRequest(iid);
  if (!found) {
    console.log(`The project has no merge request !${iid}.`);
    return 1;
  }
  console.log(`!${found.iid} ${found.title}`);
  console.log(`  ${found.state}${found.draft ? ', draft' : ''}; ${found.sourceBranch} into ${found.targetBranch}${found.sameProject ? '' : ' (from a fork)'}`);
  console.log(`  head ${found.headSha}`);
  console.log(`  ${found.url}`);
  const files = await host.changedFiles(iid);
  console.log(`  ${files.length} file(s) changed${files.length > 0 ? `: ${files.slice(0, 15).join(', ')}${files.length > 15 ? `, and ${files.length - 15} more` : ''}` : ''}`);
  const jobs = await host.jobs(found.headSha);
  console.log(jobs.length === 0 ? '  no pipeline for that commit' : `  pipeline ${jobs[0]!.pipelineId}: ${jobs.map((job) => `${job.name} ${job.status}${job.artifactsBytes === null ? '' : ' (artifacts)'}`).join(', ')}`);
  return 0;
}

/** knowledge check: the base of a project, asked without writing anything. */
async function knowledgeCheck(pool: Pool, args: string[]): Promise<number> {
  const id = args[0];
  if (!id || id.startsWith('--')) throw new Error('knowledge check needs a project id.');
  const profile = (await requireProject(pool, id)).profile.knowledge;
  if (!profile) {
    console.log(`Project ${id} declares no knowledge base: its agents work from the code and the context of its profile.`);
    return 0;
  }
  console.log(`Project ${id}, knowledge base (${profile.kind}): ${await knowledgeFor(profile).probe()}`);
  const target = knowledgeTargetOf(profile);
  console.log(target ? `An approved change gets the draft of its entry; nothing is written to ${describeTarget(target)} until you approve that draft.` : 'It is only read: approved changes get no entry.');
  return 0;
}

/** knowledge search: what an agent would be shown for a goal. */
async function knowledgeSearch(pool: Pool, args: string[]): Promise<number> {
  const [id, text] = args.filter((arg) => !arg.startsWith('--'));
  if (!id || !text?.trim()) throw new Error('knowledge search needs a project id and, in quotes, a goal or the words to search for.');
  const profile = (await requireProject(pool, id)).profile.knowledge;
  if (!profile) throw new Error(`Project ${id} declares no knowledge base.`);
  const query = args.includes('--exact') ? text.trim() : keywordsOf(text).join(' ');
  if (!query) throw new Error('That text has no word worth searching for. Give the words yourself with --exact.');
  const entries = await knowledgeFor(profile).search(query, profile.context?.maxEntries ?? DEFAULT_MAX_ENTRIES);
  console.log(`Searched for "${query}": ${entries.length} entr${entries.length === 1 ? 'y' : 'ies'}.`);
  for (const entry of entries) console.log(`\n### ${entry.title ? `${entry.title} (${entry.ref})` : entry.ref}\n${entry.text}`);
  return 0;
}

/** knowledge propose: the entry of an approved change, or a draft the person edited. */
async function knowledgePropose(config: HarnessConfig, pool: Pool, args: string[]): Promise<number> {
  const id = args[0];
  if (!id || id.startsWith('--')) throw new Error('knowledge propose needs the id of the approval of a change, or of the approval of an entry you edited.');
  const proposed = await proposeEntry(pool, config.dataDir, id, new Date(), person());
  const { knowledge } = proposed;
  if (!proposed.created) {
    console.log(`That draft was already proposed as ${proposed.id}: nothing changed in it since.`);
    return 0;
  }
  console.log(`Queued ${proposed.id}: the draft of an entry for the knowledge base (${describeTarget(knowledge.target)}), waiting for you in the inbox.`);
  console.log(`  title: ${knowledge.title}`);
  console.log(`  read it: ${draftFileOf(knowledge.dir, knowledge.target.kind).replace(/\\/g, '/')}   (draft ${knowledge.draft_sha256.slice(0, 12)})`);
  console.log('Nothing is written to the base until you approve it.');
  return 0;
}

async function ticketStatus(pool: Pool, args: string[]): Promise<number> {
  const id = args[0];
  if (!id) throw new Error('ticket status needs the id of a ticket approval.');
  const item = await getWorkItem(pool, id);
  const ticket = item ? ticketOf(item) : null;
  if (!item || !ticket) throw new Error(`${id} is not the approval of a ticket.`);
  const registered = await issueOfApproval(pool, id);
  if (!registered) {
    console.log(`${id}: ${item.status}${item.verdict ? ` ${item.verdict}` : ''}. No ticket was registered from it. Draft: ${draftPath(ticket).replace(/\\/g, '/')}`);
    return 0;
  }
  const project = await requireProject(pool, item.projectId);
  if (!project.profile.tracker) throw new Error(`${id} registered ${registered.issue} (${registered.url}), but project ${project.id} declares no tracker now to ask for its status.`);
  const issue = await trackerFor(project.profile.tracker).status(registered.issue);
  console.log(issue ? `${id}: ${ticket.tracker.kind} ${issue.id} is ${issue.status}${issue.closed ? ' (closed)' : ''}: ${issue.url}\n  subject: ${issue.subject}` : `${id}: ${ticket.tracker.kind} no longer has the issue ${registered.issue} (${registered.url}), or this account cannot see it.`);
  return 0;
}

/** ticket link: a person says an issue of the tracker explains a failing test (section 7.4, WP-ADR-056). */
async function ticketLink(pool: Pool, args: string[]): Promise<number> {
  const projectId = args[0];
  const test = option(args, '--test');
  const issue = option(args, '--issue');
  if (!projectId || projectId.startsWith('--') || !test || !issue) throw new Error('ticket link needs a project, --test "<the name of the test>" and --issue <its id in the tracker>.');
  const note = option(args, '--note');
  const linked = await linkTestToIssue(pool, { projectId, test, issue, ...(note ? { note } : {}) }, new Date(), person());
  console.log(`"${test.trim()}" is explained by ${linked.issue.id} (${linked.issue.status}): ${linked.issue.url}`);
  if (linked.replaced && linked.replaced.issue !== linked.issue.id) console.log(`  It was linked to ${linked.replaced.issue} before.`);
  console.log('  While that issue is open, a QA run that fails this test does not fail the change, as long as the smoke of the run passes.');
  return 0;
}

async function ticketUnlink(pool: Pool, args: string[]): Promise<number> {
  const projectId = args[0];
  const test = option(args, '--test');
  if (!projectId || projectId.startsWith('--') || !test) throw new Error('ticket unlink needs a project, --test "<the name of the test>" and --note "<why>".');
  const known = await unlinkTest(pool, projectId, test, option(args, '--note') ?? '', new Date(), person());
  console.log(`"${test.trim()}" is no longer linked to ${known.issue}: a run that fails it fails the change again.`);
  return 0;
}

/** ticket known: the tests of a project that have a ticket, and what the tracker says of each one now. */
async function ticketKnown(pool: Pool, args: string[]): Promise<number> {
  const projectId = args[0];
  if (!projectId || projectId.startsWith('--')) throw new Error('ticket known needs a project id.');
  const project = await requireProject(pool, projectId);
  const known = await knownTests(pool, project.id);
  if (known.length === 0) {
    console.log(`No test of ${project.id} has a ticket.`);
    return 0;
  }
  const tracker = project.profile.tracker;
  const adapter = tracker ? trackerFor(tracker) : null;
  const states = new Map<string, string>();
  for (const issue of new Set(known.map((entry) => entry.issue))) {
    if (!adapter) {
      states.set(issue, 'the project declares no tracker now: its failure counts');
      continue;
    }
    try {
      const found = await adapter.status(issue);
      states.set(issue, !found ? 'the tracker has no such issue: its failure counts' : found.closed ? `${found.status} (closed): the test must pass again` : `${found.status} (open): an expected failure while the smoke passes`);
    } catch (error) {
      states.set(issue, `the tracker did not answer (${(error as Error).message}): its failure counts`);
    }
  }
  for (const entry of known) console.log(`${entry.issue.padEnd(12)} ${entry.test}\n${''.padEnd(13)}${states.get(entry.issue)}${entry.approval ? `; from ${entry.approval}` : '; linked by a person'}`);
  return 0;
}

/** qa stats: how often tests fail, how often one is unstable, and how many reworks QA sends back (QA.txt 13.1). */
async function qaStatsReport(pool: Pool, args: string[]): Promise<number> {
  const days = Number(option(args, '--days') ?? 30);
  if (!Number.isFinite(days) || days <= 0) throw new Error('--days is a number of days, greater than 0.');
  const projectId = option(args, '--project');
  const stats = await qaStats(pool, { since: new Date(Date.now() - days * 86_400_000), ...(projectId ? { projectId } : {}) });
  if (stats.length === 0) {
    console.log(`No QA suite ran in the last ${days} day(s)${projectId ? ` for ${projectId}` : ''}.`);
    return 0;
  }
  for (const entry of stats) {
    console.log(`${entry.projectId}, last ${days} day(s): ${entry.runs} suite run(s) of ${entry.items} QA item(s), ${entry.tests} test(s)`);
    console.log(`  test failure rate  ${percent(entry.testFailureRate).padStart(6)}  ${entry.failedTests} failed`);
    console.log(`  flaky test rate    ${percent(entry.flakyTestRate).padStart(6)}  ${entry.flakyTests} passed only on a retry`);
    console.log(`  expected failures  ${String(entry.expectedFailures).padStart(6)}  not counted: their ticket was open and the smoke passed`);
    console.log(`  rework rate        ${(entry.reworkRate === null ? 'n/a' : entry.reworkRate.toFixed(2)).padStart(6)}  ${entry.reworks} rework(s) sent back by QA`);
    if (entry.flaky.length > 0) console.log(`  most unstable:\n${entry.flaky.map((test) => `    ${String(test.runs).padStart(3)} run(s)  ${test.test}`).join('\n')}`);
    if (entry.expected.length > 0) console.log(`  expected to fail:\n${entry.expected.map((test) => `    ${String(test.runs).padStart(3)} run(s)  ${test.test}  (ticket ${test.issue})`).join('\n')}`);
  }
  return 0;
}

/** project tracker: where a project registers its product bugs (WP-ADR-031), checked against the server by reading only. */
async function projectTracker(pool: Pool, args: string[]): Promise<number> {
  const id = args[0];
  if (!id || id.startsWith('--')) throw new Error('project tracker needs a project id.');
  const project = await requireProject(pool, id);
  const { tracker: current, ...rest } = project.profile;
  if (args.includes('--none')) {
    await upsertProject(pool, id, rest, new Date(), person());
    console.log(current ? `Project ${id} no longer registers its bugs in ${current.kind} ${current.url}. Findings stay in the harness.` : `Project ${id} had no tracker.`);
    return 0;
  }
  const redmine = option(args, '--redmine');
  const jira = option(args, '--jira');
  if (redmine && jira) throw new Error('project tracker takes --redmine <url> or --jira <url>, not both.');
  const url = redmine ?? jira;
  if (!url) {
    console.log(current ? `Project ${id}: ${current.kind} ${current.url}, project ${current.project}, issue type ${current.issueType}${current.module ? `, module "${current.module}"` : ''}.` : `Project ${id} declares no tracker: its findings stay in the harness.`);
    return 0;
  }
  const kind = jira ? 'jira' : 'redmine';
  const trackerProject = option(args, '--project');
  const issueType = Number(option(args, '--issue-type'));
  if (!trackerProject || !Number.isInteger(issueType) || issueType <= 0) throw new Error(`project tracker --${kind} <url> needs --project <${jira ? 'the key of the project' : 'identifier or id'}> and --issue-type <id of the issue type for a bug>.`);
  const module = option(args, '--module');
  const secret = option(args, '--secret');
  const user = option(args, '--user');
  const deployment = option(args, '--deployment');
  const tracker = { kind, url: url.replace(/\/+$/, ''), project: trackerProject, issueType, ...(module ? { module } : {}), ...(secret ? { secret } : {}), ...(user ? { user } : {}), ...(deployment ? { deployment } : {}) } as TrackerProfile;
  const wrong = trackerProfileProblems(tracker);
  if (wrong.length > 0) throw new Error(`That tracker cannot be used: ${wrong.join('; ')}. Nothing was changed.`);
  const probe = await trackerFor(tracker).probe();
  if (!probe.issueType) throw new Error(`Project ${probe.project.name} (${probe.project.id}) of ${tracker.url} does not offer the issue type ${issueType}. Nothing was changed.`);
  await upsertProject(pool, id, { ...rest, tracker }, new Date(), person());
  console.log(`Project ${id} registers its product bugs in ${tracker.url}: project ${probe.project.name} (${probe.project.id}), issue type ${probe.issueType}.`);
  console.log(`Tickets are signed by the account of the credential: ${probe.user}. Nothing is created without your approval of each draft.`);
  return 0;
}

async function deliver(pool: Pool, args: string[]): Promise<number> {
  const id = args[0];
  if (!id) throw new Error('deliver needs the id of an approved change.');
  const queued = await queueDelivery(pool, id, new Date(), person());
  if (!queued.created) console.log(`${id} already has a delivery on ${queued.target} at ${queued.base.slice(0, 12)}: ${queued.id} (${queued.status}). Another one needs a newer base: refresh the mirror first.`);
  else console.log(`Queued ${queued.id}: delivery of ${id} on ${queued.target} at ${queued.base.slice(0, 12)}. Run: npm run harness -- worker --until-idle`);
  return 0;
}

async function deliveryVerify(pool: Pool, args: string[]): Promise<number> {
  const id = args[0];
  if (!id) throw new Error('delivery verify needs the id of a push approval.');
  const check = await verifyDelivery(pool, id, new Date(), person());
  const where = `${check.ref} of ${check.source}`;
  switch (check.outcome) {
    case 'pushed':
      console.log(`${check.branch} holds the approved commit ${check.expected.slice(0, 12)} (${where}). Recorded.`);
      return 0;
    case 'absent':
      console.log(`${check.branch} is not in ${where} yet.`);
      if (!/^[a-z][a-z0-9+.-]*:\/\//i.test(check.source)) console.log('That copy shows the team server as of its last fetch, and the harness never fetches there: fetch in it, then verify again.');
      return 1;
    case 'mismatch':
      console.log(`FLAGGED: ${check.branch} holds ${check.found!.slice(0, 12)}, not the approved ${check.expected.slice(0, 12)} (${where}). Recorded.`);
      return 1;
    case 'unapproved':
      console.log(`FLAGGED: ${check.branch} was pushed but its push approval ${id} is not approved (${where}). Recorded.`);
      return 1;
    default:
      return 1;
  }
}

async function deploy(pool: Pool, sub: string | undefined, args: string[]): Promise<number> {
  const id = args[0];
  if (!sub || !id) throw new Error('deploy needs claim, done, failed or cancel, and a request id.');
  const operator = os.userInfo().username;
  const note = option(args, '--note');
  const logFile = option(args, '--log');
  const log = logFile ? fs.readFileSync(path.resolve(logFile), 'utf8') : undefined;
  switch (sub) {
    case 'claim': {
      const claim = await claimDeployment(pool, id, operator, new Date(), person());
      if (!claim.claimed) {
        console.log(`Not claimed: ${claim.reason}`);
        return 1;
      }
      console.log(`${id}: ${claim.ask.resource_id} is reserved for you until ${at(claim.until)} UTC (lease ${claim.lease.leaseId}, token ${claim.lease.fencingToken}).\n`);
      console.log(claim.steps);
      return 0;
    }
    case 'done':
    case 'failed': {
      const result = await reportDeployment(pool, id, { operator, outcome: sub === 'done' ? 'deployed' : 'failed', ...(option(args, '--commit') ? { commit: option(args, '--commit') } : {}), ...(note ? { note } : {}), ...(log ? { log } : {}) }, new Date(), person());
      const v = result.verification;
      if (sub === 'done') console.log(`${id}: ${v.ready ? 'ready' : 'NOT ready'}; the environment reports ${v.reportedCommit ?? 'no commit'}; verification ${v.level} (needs ${result.ask.minimum}).`);
      console.log(`${id}: ${result.request.status}${result.request.verdict ? ` ${result.request.verdict}` : ''}. ${result.next}`);
      return result.ok ? 0 : 1;
    }
    case 'cancel': {
      const { qaItem, approvalId } = await cancelDeployment(pool, id, note ?? '', new Date(), person());
      console.log(`${id}: cancelled. QA ${qaItem} ended BLOCKED; the decision waits in your inbox: ${approvalId}.`);
      return 0;
    }
    default:
      throw new Error(`Unknown deploy command: ${sub}. Use claim, done, failed or cancel.`);
  }
}

async function resourceStatus(pool: Pool, args: string[]): Promise<number> {
  const overview = await resourceOverview(pool, args[0]);
  if (overview.length === 0) {
    console.log(args[0] ? `No environment ${args[0]}.` : 'No QA environment registered.');
    return args[0] ? 1 : 0;
  }
  for (const { resource, lease, note, noteAt } of overview) {
    console.log(`${resource.id.padEnd(22)} ${resource.status.padEnd(12)} ${resource.projectId}  ${resource.url}`);
    console.log(`  baseline ${resource.baselineSha?.slice(0, 12) ?? 'none'}, deployed ${resource.deployedSha?.slice(0, 12) ?? 'nothing known'}`);
    if (lease) console.log(`  lease ${lease.leaseId} ${lease.status}${lease.overdue ? ' (overdue)' : ''}: ${lease.holder.kind} ${lease.holder.id}, for ${lease.ownerItemId ?? 'no item'}${lease.status === 'expired' ? `  -> lease recover ${lease.leaseId} --note "..."` : ''}`);
    if (note) console.log(`  note (${noteAt ? at(noteAt) : '?'} UTC): ${note}`);
    for (const space of await pendingNamespaces(pool, resource.id)) console.log(`  test data ${space.id} of QA ${space.workItemId}: ${space.status === 'open' ? 'its run still holds it, or was interrupted' : 'not verified as removed'}`);
    if (resource.status === 'QUARANTINED') console.log(`  recover it: npm run harness -- resource recover ${resource.id}`);
  }
  return 0;
}

const RETAINED_WORDS: Record<RetainedKind, string> = {
  evidence: 'evidence packages',
  deployment: 'deployment packages',
  workdir: 'QA working folders',
  'run-logs': 'agent run logs',
  'worker-log': 'worker log files',
};

/**
 * retention plan | apply: what is past the days its project keeps it (WP-ADR-058). `plan` only reads.
 * `apply` removes exactly that, computed again, and only with --yes: nothing is ever removed on its own.
 */
async function retention(config: HarnessConfig, pool: Pool, sub: 'plan' | 'apply', args: string[]): Promise<number> {
  const projectId = option(args, '--project');
  const now = new Date();
  const scope = { now, ...(projectId ? { projectId } : {}) };
  const describe = (plan: RetentionPlan, verb: string): void => {
    for (const total of planTotals(plan.entries)) console.log(`  ${String(total.items).padStart(5)} ${RETAINED_WORDS[total.kind].padEnd(20)} ${String(total.files).padStart(6)} file(s)  ${megabytes(total.bytes).padStart(10)}  ${verb}`);
    const stays = [
      ...(plan.kept.open > 0 ? [`${plan.kept.open} of chains still open`] : []),
      ...(plan.kept.young > 0 ? [`${plan.kept.young} not old enough yet`] : []),
      ...(plan.kept.forever > 0 ? [`${plan.kept.forever} kept forever by their project`] : []),
    ];
    if (stays.length > 0) console.log(`  Staying: ${stays.join(', ')}.`);
  };

  if (sub === 'plan' || !args.includes('--yes')) {
    const plan = await retentionPlan(pool, config.dataDir, scope);
    if (plan.entries.length === 0) console.log(`Nothing is past its retention${projectId ? ` in ${projectId}` : ''}.`);
    else {
      console.log(`Past its retention${projectId ? ` in ${projectId}` : ''}, as of ${at(now)} UTC:`);
      describe(plan, 'would be removed');
      for (const entry of plan.entries.slice(0, 40)) console.log(`    ${entry.kind.padEnd(11)} ${(entry.itemId ?? path.basename(entry.path)).padEnd(24)} ${(entry.projectId ?? '').padEnd(16)} closed ${at(entry.since)}  kept ${entry.days} days  ${megabytes(entry.bytes)}`);
      if (plan.entries.length > 40) console.log(`    ... and ${plan.entries.length - 40} more`);
      console.log('  The event ledger, the database and the hash of every evidence file stay.');
      console.log(sub === 'apply' ? '  Nothing was removed: run it again with --yes to remove exactly this.' : `  Remove it with: npm run harness -- retention apply${projectId ? ` --project ${projectId}` : ''} --yes`);
    }
    if (plan.entries.length === 0) describe(plan, '');
    return sub === 'apply' && plan.entries.length > 0 ? 1 : 0;
  }

  const outcome = await applyRetention(pool, config.dataDir, { ...scope, actor: person() });
  if (outcome.plan.entries.length === 0) {
    console.log(`Nothing is past its retention${projectId ? ` in ${projectId}` : ''}.`);
    return 0;
  }
  console.log(`Removed, in your name (${person().id}):`);
  for (const total of planTotals(outcome.removed)) console.log(`  ${String(total.items).padStart(5)} ${RETAINED_WORDS[total.kind].padEnd(20)} ${String(total.files).padStart(6)} file(s)  ${megabytes(total.bytes).padStart(10)}`);
  for (const failure of outcome.failed) console.log(`  NOT removed: ${failure.entry.path}: ${failure.error}`);
  console.log('  The event ledger, the database and the hash of every evidence file stay.');
  return outcome.failed.length === 0 ? 0 : 1;
}

/** data list: the data space of each QA run, and what became of its data. */
async function dataList(pool: Pool, args: string[]): Promise<number> {
  const status = option(args, '--status');
  if (status !== undefined && !(NAMESPACE_STATUSES as readonly string[]).includes(status)) throw new Error(`--status is one of ${NAMESPACE_STATUSES.join(', ')}.`);
  const resourceId = option(args, '--resource');
  const workItemId = option(args, '--item');
  const spaces = await listNamespaces(pool, { ...(resourceId ? { resourceId } : {}), ...(workItemId ? { workItemId } : {}), ...(status ? { status: status as NamespaceStatus } : {}) });
  if (spaces.length === 0) console.log('No QA run opened a data space yet.');
  for (const space of spaces) {
    const reason = typeof space.details.reason === 'string' ? `: ${space.details.reason}` : '';
    console.log(`${space.id.padEnd(24)} ${space.status.padEnd(11)} ${space.resourceId}  QA ${space.workItemId} (attempt ${space.attempt})  ${at(space.createdAt)} UTC${reason}`);
  }
  return 0;
}

async function resourceRecover(config: HarnessConfig, pool: Pool, args: string[]): Promise<number> {
  const id = args[0];
  if (!id) throw new Error('resource recover needs the id of a quarantined environment.');
  const commit = option(args, '--commit');
  const note = option(args, '--note');
  const result = await recoverResource(pool, id, {
    person: os.userInfo().username,
    ...(commit ? { commit } : {}),
    ...(note ? { note } : {}),
    force: args.includes('--force'),
    deploy: new ComposeDeployAdapter(),
    dataDir: config.dataDir,
    now: () => new Date(),
    log: (message) => console.log(message),
  });
  if (result.forced) console.log(`${id} is AVAILABLE on your word, without verification. Recorded with your note.`);
  else if (result.ok) console.log(`${id} is AVAILABLE: the baseline ${result.resource.baselineSha?.slice(0, 12) ?? '(none)'} is ${result.verification.level} and answers.`);
  else console.log(`${id} stays QUARANTINED: ${result.reasons.join('; ')}.`);
  return result.ok ? 0 : 1;
}

async function leaseRecover(pool: Pool, args: string[]): Promise<number> {
  const worker = option(args, '--worker');
  const id = args[0] && !args[0].startsWith('--') ? Number(args[0]) : undefined;
  if (id !== undefined && !Number.isInteger(id)) throw new Error(`${args[0]} is not a lease id.`);
  const notes = await recoverLeases(pool, { ...(id !== undefined ? { leaseId: id } : {}), ...(worker ? { holderId: worker } : {}) }, option(args, '--note') ?? '', new Date(), person());
  for (const note of notes) console.log(note);
  return 0;
}

async function restore(config: HarnessConfig, backupDir: string): Promise<number> {
  const result = await restoreBackup(config, () => createPool(config.databaseUrl), path.resolve(backupDir), new Date(), person(), (message) => console.log(message));
  console.log(`Relocated rows: ${Object.entries(result.relocated).map(([table, n]) => `${table} ${n}`).join(', ')}. Migrations applied: ${result.migrations.length}.`);
  // The restore is only done when the restored copy proves itself.
  return withPool(config, async (pool) => {
    const problems: string[] = [];
    const chain = await verifyChain(pool);
    const expected = result.manifest.events;
    const { rows } = await pool.query<{ hash: string }>('SELECT hash FROM events WHERE seq = $1', [expected.lastSeq]);
    if (!chain.ok) problems.push(`event chain broken at ${chain.brokenAt}: ${chain.reason}`);
    if (rows[0]?.hash !== expected.lastHash) problems.push(`event ${expected.lastSeq} does not carry the hash recorded in the backup`);
    console.log(`Events: chain ${chain.ok ? 'intact' : 'BROKEN'}, ${chain.events} events (${expected.count} in the backup plus the restore).`);

    const evidenceRoot = path.join(config.dataDir, 'evidence');
    const evidenceDirs = fs.existsSync(evidenceRoot) ? fs.readdirSync(evidenceRoot) : [];
    const badEvidence = evidenceDirs.filter((dir) => verifyEvidence(path.join(evidenceRoot, dir)).length > 0);
    problems.push(...badEvidence.map((dir) => `evidence of ${dir} does not match its manifest`));
    console.log(`Evidence: ${evidenceDirs.length - badEvidence.length} of ${evidenceDirs.length} packages match their manifest.`);

    const pending = await inbox(pool);
    const stale = pending.flatMap((item) => {
      const subject = item.envelope.subject as Subject | undefined;
      const ticket = ticketOf(item);
      const knowledge = knowledgeOf(item);
      const reason = ticket ? draftStaleReason(ticket) : knowledge ? entryStaleReason(knowledge) : subject ? staleReason(subject) : null;
      return reason ? [`${item.id}: ${reason}`] : [];
    });
    problems.push(...stale);
    console.log(`Pending approvals: ${pending.length - stale.length} of ${pending.length} still match what was reviewed (commit and diff, or the draft of a ticket or of a knowledge base entry) at the new paths.`);

    if (problems.length > 0) {
      console.error(`The restored copy has problems:\n- ${problems.join('\n- ')}`);
      return 1;
    }
    console.log('Restore verified.');
    return 0;
  });
}

const defaultWorkerId = (): string => process.env.HARNESS_WORKER_ID ?? `${os.hostname().toLowerCase()}-worker`;

/** The id names the worker's lock, its leases and its log file. */
function workerIdOf(args: string[]): string {
  const id = option(args, '--id') ?? defaultWorkerId();
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,62}$/.test(id)) throw new Error(`Worker id "${id}" may only hold letters, digits, dots, hyphens and underscores.`);
  return id;
}

async function worker(config: HarnessConfig, args: string[]): Promise<number> {
  const mode = args.includes('--once') ? 'once' : args.includes('--until-idle') ? 'until-idle' : 'forever';
  const logFile = option(args, '--log-file');
  const controller = new AbortController();
  // Ctrl+C, Ctrl+Break and a polite kill all mean: finish the current item, then stop.
  for (const signal of ['SIGINT', 'SIGTERM', 'SIGBREAK'] as const) {
    process.once(signal, () => {
      console.log('Stopping after the current item...');
      controller.abort();
    });
  }
  const log = (message: string): void => {
    const line = `${new Date().toISOString().slice(0, 19).replace('T', ' ')}  ${message}`;
    console.log(line);
    if (logFile) fs.appendFileSync(logFile, `${line}\n`);
  };
  if (logFile) fs.mkdirSync(path.dirname(logFile), { recursive: true });
  return withPool(config, async (pool) => {
    const ctx: HandlerContext = {
      db: pool,
      provider: new ClaudeHeadlessProvider(),
      workerId: workerIdOf(args),
      dataDir: config.dataDir,
      model: 'opus',
      // The values of section 6.3 unless the env file of this machine says otherwise (WP-ADR-059).
      ttlSeconds: config.leaseTtlSeconds,
      heartbeatMs: config.heartbeatSeconds * 1000,
      now: () => new Date(),
      log,
      qa: { deploy: new ComposeDeployAdapter(), suites: { 'node-test': new NodeTestSuiteAdapter(), k0lmena: new K0lmenaSuiteAdapter(path.join(config.dataDir, 'suites', 'k0lmena')) } },
    };
    // Notifications are part of running unattended; the bounded modes stay quiet as before.
    const notifiers = mode === 'forever' ? notifiersFor(config.notify, config.dataDir, config.notifyFile) : undefined;
    log(`worker ${ctx.workerId} started (pid ${process.pid}, ${mode}${notifiers ? `, notifications: ${notifiers.map((n) => n.name).join(', ')}` : ''}; heartbeat every ${config.heartbeatSeconds} s, leases expire after ${config.leaseTtlSeconds} s without one)`);
    // Only what this machine can really do; --capabilities may narrow it, never widen it (WP-ADR-040).
    const declared = list(option(args, '--capabilities'));
    const detect = () => {
      const detected = detectCapabilities();
      const { capabilities, warnings } = effectiveCapabilities(detected, declared);
      return { capabilities, versions: detected.versions, missing: detected.missing, warnings };
    };
    const first = detect();
    for (const warning of first.warnings) log(`warning: ${warning}`);
    const missing = Object.entries(first.missing).map(([name, why]) => `${name} (${why})`);
    log(`capabilities: ${first.capabilities.join(', ') || 'none'}${missing.length ? `; missing: ${missing.join(', ')}` : ''}`);
    const result = await runWorker(ctx, {
      pools: list(option(args, '--pools')) ?? WORKER_POOLS,
      capabilities: first.capabilities,
      versions: first.versions,
      ...(mode === 'forever' ? { redetect: detect } : {}),
      mode,
      pollMs: 5000,
      signal: controller.signal,
      ...(notifiers ? { notifiers } : {}),
    });
    log(`Worker ${ctx.workerId} processed ${result.processed} item(s).`);
    return 0;
  }, 8);
}

/**
 * Starts workers detached from this terminal, each with its own id and log, then waits until every
 * one reports itself alive. Workers with other ids may already run; the same id twice cannot.
 */
async function workerStart(config: HarnessConfig, pool: Pool, args: string[]): Promise<number> {
  const ids = workerIds(workerIdOf(args), Number(option(args, '--count') ?? 1));
  const running = (await listWorkers(pool)).filter((w) => ids.includes(w.workerId) && ['alive', 'stopping'].includes(workerState(w, new Date())));
  if (running.length > 0) {
    console.log(`Already running: ${running.map((w) => `${w.workerId} (pid ${w.pid}, ${workerState(w, new Date())})`).join(', ')}. Stop it first with: worker stop --id <id>, or start others with --id.`);
    return 1;
  }
  const pools = option(args, '--pools');
  const declared = option(args, '--capabilities');
  const day = new Date().toISOString().slice(0, 10);
  const children = ids.map((id) => {
    const logFile = path.join(config.dataDir, 'logs', `${id}-${day}.log`);
    fs.mkdirSync(path.dirname(logFile), { recursive: true });
    const child = spawn(process.execPath, [path.join(REPO_ROOT, 'src', 'cli.ts'), 'worker', '--id', id, '--log-file', logFile, ...(pools ? ['--pools', pools] : []), ...(declared ? ['--capabilities', declared] : [])], {
      cwd: REPO_ROOT,
      detached: true,
      stdio: 'ignore',
      windowsHide: true,
    });
    child.unref();
    return { id, pid: child.pid, logFile };
  });
  const pending = new Set(children.map((child) => child.id));
  for (let waited = 0; waited < 20_000 && pending.size > 0; waited += 500) {
    await new Promise((resolve) => setTimeout(resolve, 500));
    const alive = (await listWorkers(pool)).filter((w) => workerState(w, new Date()) === 'alive');
    for (const child of children) {
      if (pending.has(child.id) && alive.some((w) => w.workerId === child.id && w.pid === child.pid)) {
        pending.delete(child.id);
        console.log(`Worker ${child.id} running in the background (pid ${child.pid}). Log: ${child.logFile}`);
      }
    }
  }
  for (const child of children.filter((c) => pending.has(c.id))) console.log(`Worker ${child.id} did not report itself alive within 20 s. Look at ${child.logFile}.`);
  if (pending.size === 0) console.log('Stop them with: npm run harness -- worker stop');
  return pending.size === 0 ? 0 : 1;
}

async function workerStop(pool: Pool, args: string[]): Promise<number> {
  const id = option(args, '--id');
  const asked = await requestStop(pool, new Date(), id);
  console.log(asked.length > 0 ? `Asked to stop after the current item: ${asked.join(', ')}.` : `No running worker${id ? ` named ${id}` : ''} to stop.`);
  return 0;
}

async function workerStatus(config: HarnessConfig, pool: Pool): Promise<number> {
  const now = new Date();
  const workers = await listWorkers(pool);
  if (workers.length === 0) console.log('No worker has run yet. Start one with: npm run harness -- worker start');
  for (const w of workers) {
    const seen = Math.round((now.getTime() - w.lastSeenAt.getTime()) / 1000);
    console.log(`${w.workerId.padEnd(28)} ${workerState(w, now).padEnd(9)} pid ${String(w.pid).padEnd(7)} processed ${String(w.processed).padEnd(4)} seen ${seen}s ago${w.currentItem ? `  working on ${w.currentItem}` : ''}`);
    if (workerState(w, now) !== 'stopped') {
      const versions = Object.entries(w.versions).map(([tool, version]) => `${tool} ${version}`).join(', ');
      console.log(`${' '.repeat(29)}can: ${w.capabilities.join(', ') || 'nothing'}${versions ? `  (${versions})` : ''}`);
    }
  }
  // Queued work that no live worker can take would wait forever without anyone noticing.
  for (const gap of await uncoveredRequirements(pool, now)) {
    console.log(`Waiting for a capability: ${gap.items.length} item(s) need ${gap.lacking.join(' and ') || gap.requires.join(', ')}, which no live worker has (${gap.items.slice(0, 3).join(', ')}${gap.items.length > 3 ? ', ...' : ''}).`);
  }
  const cursor = await pool.query<{ last_seq: string; updated_at: Date }>("SELECT last_seq, updated_at FROM notifier_cursor WHERE id = 'default'");
  const head = await pool.query<{ seq: string | null }>('SELECT max(seq) AS seq FROM events');
  if (cursor.rows[0]) console.log(`Notifications: read up to event ${cursor.rows[0].last_seq} of ${head.rows[0]?.seq ?? 0} (channels: ${channelNames(config).join(', ')}).`);
  return 0;
}

/** The channels of this machine by name. A channels file that cannot be read is said, not hidden. */
function channelNames(config: HarnessConfig): string[] {
  const named = ['file', ...(config.notify ?? '').split(',').map((name) => name.trim().toLowerCase()).filter(Boolean)];
  if (!config.notifyFile) return named;
  try {
    return [...named, ...readChannels(config.notifyFile).map((channel) => channel.name)];
  } catch {
    return [...named, 'the channels file cannot be read: run "notify channels"'];
  }
}

/** serve: the HTTP API of the harness on the loopback interface, until Ctrl+C (WP-ADR-047). */
async function serve(config: HarnessConfig, args: string[]): Promise<number> {
  const port = Number(option(args, '--port') ?? DEFAULT_API_PORT);
  if (!Number.isInteger(port) || port < 1024 || port >= WINDOWS_DYNAMIC_PORTS.first) throw new Error(`--port is a port between 1024 and ${WINDOWS_DYNAMIC_PORTS.first - 1}.`);
  const { token, file, created } = apiToken(config.envFile);
  const pool = createPool(config.databaseUrl, 4);
  try {
    await requireCurrentSchema(pool);
    // What a person does from the screen is recorded in their name, and as done from the web.
    const readOnly = args.includes('--read-only');
    const server = createApiServer({ db: pool, dataDir: config.dataDir, token, actor: { kind: 'human', id: `${os.userInfo().username} (web)` }, readOnly, now: () => new Date() });
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(port, '127.0.0.1', resolve);
    });
    console.log(`The screen of the harness is at http://127.0.0.1:${port}/ and its API at http://127.0.0.1:${port}${API_PREFIX} (this machine only). Ctrl+C stops it.`);
    if (readOnly) console.log('Started to show only: nothing can be approved, reported or queued from it.');
    console.log(`Every call needs the token ${created ? 'just created ' : ''}in ${file.replace(/\\/g, '/')}: "Authorization: Bearer <token>".`);
    await new Promise<void>((resolve) => {
      const stop = (): void => {
        server.closeAllConnections();
        server.close(() => resolve());
      };
      process.once('SIGINT', stop);
      process.once('SIGTERM', stop);
    });
    return 0;
  } finally {
    await pool.end();
  }
}

const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '::1']);

function describePoll(result: PollResult): void {
  if (result.problem) {
    console.log(`${result.projectId}: the host could not be asked: ${result.problem}`);
    return;
  }
  console.log(`${result.projectId}: ${result.seen} open merge request(s); ${result.queued.length} queued for QA${result.queued.length > 0 ? ` (${result.queued.map((entry) => `!${entry.iid} as ${entry.id}`).join(', ')})` : ''}.`);
  for (const left of result.left) console.log(`  !${left.iid} left alone: ${left.reason}`);
}

async function pollOnce(pool: Pool, projectId?: string): Promise<PollResult[]> {
  const projects = projectId ? [await requireProject(pool, projectId)] : await polledProjects(pool);
  const results: PollResult[] = [];
  for (const project of projects) results.push(await pollProject(pool, project, new Date()));
  return results;
}

/** intake serve: the door a code host knocks on (WP-ADR-053), and the polling for hosts that cannot reach it. */
async function intakeServe(config: HarnessConfig, args: string[]): Promise<number> {
  const port = Number(option(args, '--port') ?? DEFAULT_INTAKE_PORT);
  if (!Number.isInteger(port) || port < 1024 || port >= WINDOWS_DYNAMIC_PORTS.first) throw new Error(`--port is a port between 1024 and ${WINDOWS_DYNAMIC_PORTS.first - 1}.`);
  const host = option(args, '--host') ?? '127.0.0.1';
  const pollMinutes = option(args, '--poll-minutes') === undefined ? 0 : Number(option(args, '--poll-minutes'));
  if (!Number.isFinite(pollMinutes) || pollMinutes < 0 || (pollMinutes > 0 && pollMinutes < 1)) throw new Error('--poll-minutes is a number of minutes, 1 or more.');
  const pool = createPool(config.databaseUrl, 4);
  try {
    await requireCurrentSchema(pool);
    const log = (message: string): void => console.log(`${new Date().toISOString().slice(11, 19)} ${message}`);
    const intake = createIntakeServer({ db: pool, now: () => new Date(), log });
    await new Promise<void>((resolve, reject) => {
      intake.server.once('error', reject);
      intake.server.listen(port, host, resolve);
    });
    console.log(`Events of code hosts are taken at http://${host.includes(':') ? `[${host}]` : host}:${port}/hooks/<kind>/<project id>, for projects whose profile names codeHost.intake.webhookSecret. Ctrl+C stops it.`);
    console.log(LOOPBACK_HOSTS.has(host)
      ? 'It listens on this machine only: a host elsewhere reaches it through whatever forwards to this port, or not at all (then use --poll-minutes).'
      : `It listens on ${host}: other machines can call it. An event is believed only when it proves it knows the secret of its project.`);
    const left = await intake.drain();
    if (left > 0) log(`intake: ${left} event(s) taken in earlier were acted on now`);
    let polling = false;
    const poll = async (): Promise<void> => {
      if (polling) return;
      polling = true;
      try {
        for (const result of await pollOnce(pool)) if (result.problem || result.queued.length > 0) describePoll(result);
      } catch (error) {
        log(`intake: polling failed: ${(error as Error).message}`);
      } finally {
        polling = false;
      }
    };
    const timer = pollMinutes > 0 ? setInterval(() => void poll(), pollMinutes * 60_000) : null;
    if (pollMinutes > 0) {
      console.log(`Every ${pollMinutes} minute(s) it asks the hosts of the projects whose profile says codeHost.intake.poll.`);
      await poll();
    }
    await new Promise<void>((resolve) => {
      const stop = (): void => {
        if (timer) clearInterval(timer);
        intake.server.closeAllConnections();
        intake.server.close(() => resolve());
      };
      process.once('SIGINT', stop);
      process.once('SIGTERM', stop);
    });
    await intake.idle();
    return 0;
  } finally {
    await pool.end();
  }
}

/** intake poll: ask the hosts once, now. */
async function intakePoll(pool: Pool, args: string[]): Promise<number> {
  const results = await pollOnce(pool, option(args, '--project'));
  if (results.length === 0) console.log('No project asks for polling: set codeHost.intake.poll in a profile.');
  for (const result of results) describePoll(result);
  return results.some((result) => result.problem) ? 1 : 0;
}

/** intake status: what code hosts said lately, and what was done about it. */
async function intakeStatus(pool: Pool, args: string[]): Promise<number> {
  const events = await recentEvents(pool, { ...(option(args, '--project') ? { projectId: option(args, '--project')! } : {}) });
  if (events.length === 0) console.log('No event of a code host was taken in.');
  for (const event of events) {
    console.log(`${String(event.id).padStart(5)}  ${event.receivedAt.toISOString().slice(0, 19)}  ${event.projectId}  ${event.kind}${event.action ? ` ${event.action}` : ''}${event.mergeRequest ? ` !${event.mergeRequest}` : ''}  ${event.status}${event.outcome ? `: ${event.outcome}` : ''}`);
  }
  return 0;
}

/** intake process: act on what was taken in and not looked at, and try again one that failed. */
async function intakeProcess(pool: Pool, args: string[]): Promise<number> {
  const given = args[0] && !args[0].startsWith('--') ? Number(args[0]) : null;
  if (given !== null && !Number.isInteger(given)) throw new Error('intake process takes the number of an event, as intake status shows it.');
  const ids = given !== null ? [given] : await pendingEvents(pool);
  if (ids.length === 0) console.log('Nothing is waiting to be looked at.');
  for (const id of ids) {
    const event = await processEvent(pool, id, new Date());
    console.log(`${event.id}: ${event.status}${event.outcome ? `, ${event.outcome}` : ''}`);
  }
  return 0;
}

/** notify channels: what this machine would tell, and to whom. Sends nothing and shows no address. */
function notifyChannels(config: HarnessConfig): number {
  console.log(`file: ${path.join(config.dataDir, 'notifications.log').replace(/\\/g, '/')}; always on, and the record of what was sent`);
  for (const name of (config.notify ?? '').split(',').map((entry) => entry.trim().toLowerCase()).filter(Boolean)) console.log(`${name}: from HARNESS_NOTIFY; takes every kind`);
  if (!config.notifyFile) {
    console.log('No channels file: set HARNESS_NOTIFY_FILE in the env file to reach a chat, a phone or a program of yours.');
    return 0;
  }
  for (const channel of readChannels(config.notifyFile)) console.log(describeChannel(channel));
  // Building them reads their secrets: a channel that cannot be built is known now, not at the first notification.
  notifiersFor(config.notify, config.dataDir, config.notifyFile);
  console.log('Every channel can be built. Send a test through all of them with: npm run harness -- notify test');
  return 0;
}

async function notifyTest(config: HarnessConfig): Promise<number> {
  const notifiers = notifiersFor(config.notify, config.dataDir, config.notifyFile);
  let failed = false;
  for (const notifier of notifiers) {
    try {
      await notifier.send({ kind: 'test', title: 'Test notification', body: 'If you can read this, the harness can reach you.' });
      console.log(`${notifier.name}: sent`);
    } catch (error) {
      failed = true;
      console.log(`${notifier.name}: FAILED: ${(error as Error).message}`);
    }
  }
  return failed ? 1 : 0;
}

async function main(argv: string[]): Promise<number> {
  const [command, sub, ...rest] = argv;
  if (command === 'init') return init();
  if (command === 'doctor') {
    const report = await runDoctor();
    console.log(argv.includes('--json') ? JSON.stringify(report, null, 2) : formatReport(report.results));
    return report.exitCode;
  }
  if (command === undefined || command === 'help') {
    console.log(USAGE);
    return 0;
  }

  const config = loadConfig();
  schemaMustBeCurrent = !WORKS_ON_ANY_SCHEMA.has(command);
  switch (command) {
    case 'db':
      if (sub === 'up') {
        const code = compose(config, ['up', '-d', '--wait']);
        if (code !== 0) return code;
        return withPool(config, async (pool) => {
          const applied = await migrate(pool);
          console.log(applied.length > 0 ? `Applied: ${applied.join(', ')}` : 'No pending migrations.');
          return 0;
        });
      }
      if (sub === 'migrate') {
        return withPool(config, async (pool) => {
          const applied = await migrate(pool);
          console.log(applied.length > 0 ? `Applied: ${applied.join(', ')}` : 'No pending migrations.');
          return 0;
        });
      }
      if (sub === 'down') return compose(config, ['stop']);
      break;
    case 'pilot':
      if (sub === 'init') {
        return withPool(config, async (pool) => {
          await migrate(pool);
          const suite = option(rest, '--suite') ?? 'node-test';
          if (suite !== 'node-test' && suite !== 'k0lmena') throw new Error('--suite is node-test or k0lmena.');
          const k0lmenaSource = option(rest, '--k0lmenia');
          const deployMode = option(rest, '--deploy') ?? 'compose';
          if (deployMode !== 'compose' && deployMode !== 'manual') throw new Error('--deploy is compose or manual.');
          const result = await initPilot(pool, config.dataDir, new Date(), person(), { suite, deploy: deployMode, ...(k0lmenaSource ? { k0lmenaSource: path.resolve(k0lmenaSource) } : {}) });
          console.log(`${result.created ? 'Created' : 'Kept'} ${result.appRepo}\nQA suite (${suite}): ${result.qaRepo} at ${result.profile.qa?.suite.ref.slice(0, 12)}\nProject demo-app and environment qa-demo-app registered, deployed by ${deployMode === 'manual' ? 'a person (deploy claim / deploy done)' : 'the harness with Docker Compose'}.`);
          return 0;
        });
      }
      break;
    case 'project':
      if (sub === 'add' && rest[0] === MV3_INVENTARIO) {
        const source = option(rest, '--source');
        if (!source) throw new Error('project add mv3-inventario needs --source <path to the inventario repository>.');
        const suite = option(rest, '--suite') ?? 'node-test';
        if (suite !== 'node-test' && suite !== 'k0lmena') throw new Error('--suite is node-test or k0lmena.');
        const k0lmenaSource = option(rest, '--k0lmenia');
        const upstreamRef = option(rest, '--upstream-ref');
        return withPool(config, async (pool) => {
          await migrate(pool);
          const result = await addMuranoInventario(pool, config.dataDir, path.resolve(source), new Date(), (message) => console.log(message), person(), {
            suite,
            ...(k0lmenaSource ? { k0lmenaSource: path.resolve(k0lmenaSource) } : {}),
            ...(upstreamRef ? { upstreamRef } : {}),
            resetBase: rest.includes('--reset-base'),
          });
          showRegistration(result);
          return 0;
        });
      }
      if (sub === 'add' && rest[0] && !rest[0].startsWith('--')) {
        const file = path.resolve(rest[0]);
        const variables: Record<string, string> = {};
        rest.forEach((arg, index) => {
          if (arg !== '--set') return;
          const [name, ...value] = (rest[index + 1] ?? '').split('=');
          if (!name || value.length === 0) throw new Error('--set needs NAME=value.');
          variables[name] = value.join('=');
        });
        return withPool(config, async (pool) => {
          await migrate(pool);
          showRegistration(await registerProject(pool, config.dataDir, file, new Date(), (message) => console.log(message), person(), {
            layers: (list(option(rest, '--with')) ?? []).map((layer) => path.resolve(layer)),
            variables,
            resetBase: rest.includes('--reset-base'),
          }));
          return 0;
        });
      }
      if (sub === 'add') throw new Error('project add needs the profile file of the project (JSON). See the README: "Dar de alta un proyecto".');
      if (sub === 'tracker') return withPool(config, (pool) => projectTracker(pool, rest));
      if (sub === 'refresh' && rest[0]) {
        return withPool(config, async (pool) => {
          const project = await requireProject(pool, rest[0]!);
          const resourceId = project.profile.qa?.environment.resourceId;
          if (!resourceId) throw new Error(`Project ${rest[0]} has no QA environment.`);
          const head = headSha(project.profile.repo, project.profile.defaultBranch);
          const { from, to } = await refreshBaseline(pool, resourceId, head, new Date(), person());
          console.log(from === to ? `${resourceId} already restores to ${to.slice(0, 12)}.` : `${resourceId} now restores to ${to.slice(0, 12)} (was ${from?.slice(0, 12) ?? 'none'}). Its next QA run deploys and restores to it.`);
          return 0;
        });
      }
      break;
    case 'submit':
      if (sub === 'spec') return withPool(config, (pool) => submitSpec(pool, rest));
      if (sub === 'dev') return withPool(config, (pool) => submitDev(pool, rest));
      if (sub === 'qa') return withPool(config, (pool) => submitQa(pool, rest));
      break;
    case 'spec':
      if (sub === 'show') return withPool(config, (pool) => specShow(pool, rest));
      break;
    case 'prioritize':
      return withPool(config, (pool) => prioritize(pool, argv.slice(1)));
    case 'times':
      return withPool(config, (pool) => times(pool, argv.slice(1)));
    case 'worker':
      if (sub === 'start') return withPool(config, (pool) => workerStart(config, pool, rest));
      if (sub === 'stop') return withPool(config, (pool) => workerStop(pool, rest));
      if (sub === 'status') return withPool(config, (pool) => workerStatus(config, pool));
      return worker(config, argv.slice(1));
    case 'notify':
      if (sub === 'test') return notifyTest(config);
      if (sub === 'channels') return notifyChannels(config);
      break;
    case 'serve':
      return serve(config, argv.slice(1));
    case 'status':
      return withPool(config, (pool) => status(pool, argv.slice(1)));
    case 'inbox':
      return withPool(config, showInbox);
    case 'approve':
      return withPool(config, (pool) => decide(config, pool, argv.slice(1), 'approved'));
    case 'reject':
      return withPool(config, (pool) => decide(config, pool, argv.slice(1), 'rejected'));
    case 'deliver':
      return withPool(config, (pool) => deliver(pool, argv.slice(1)));
    case 'delivery':
      if (sub === 'verify') return withPool(config, (pool) => deliveryVerify(pool, rest));
      break;
    case 'ticket':
      if (sub === 'propose') return withPool(config, (pool) => ticketPropose(config, pool, rest));
      if (sub === 'status') return withPool(config, (pool) => ticketStatus(pool, rest));
      if (sub === 'link') return withPool(config, (pool) => ticketLink(pool, rest));
      if (sub === 'unlink') return withPool(config, (pool) => ticketUnlink(pool, rest));
      if (sub === 'known') return withPool(config, (pool) => ticketKnown(pool, rest));
      break;
    case 'qa':
      if (sub === 'stats') return withPool(config, (pool) => qaStatsReport(pool, rest));
      break;
    case 'intake':
      if (sub === 'serve') return intakeServe(config, rest);
      if (sub === 'poll') return withPool(config, (pool) => intakePoll(pool, rest));
      if (sub === 'status') return withPool(config, (pool) => intakeStatus(pool, rest));
      if (sub === 'process') return withPool(config, (pool) => intakeProcess(pool, rest));
      break;
    case 'codehost':
      if (sub === 'check') return withPool(config, (pool) => codeHostCheck(pool, rest));
      if (sub === 'mr') return withPool(config, (pool) => codeHostMergeRequest(pool, rest));
      break;
    case 'knowledge':
      if (sub === 'check') return withPool(config, (pool) => knowledgeCheck(pool, rest));
      if (sub === 'search') return withPool(config, (pool) => knowledgeSearch(pool, rest));
      if (sub === 'propose') return withPool(config, (pool) => knowledgePropose(config, pool, rest));
      break;
    case 'deploy':
      return withPool(config, (pool) => deploy(pool, sub, rest));
    case 'resource':
      if (sub === 'status') return withPool(config, (pool) => resourceStatus(pool, rest));
      if (sub === 'recover') return withPool(config, (pool) => resourceRecover(config, pool, rest));
      if (sub === 'port' && rest[0] && rest[1]) {
        return withPool(config, async (pool) => {
          const moved = await changeEnvironmentPort(pool, rest[0]!, Number(rest[1]), new Date(), person());
          console.log(`${rest[0]} now answers at ${moved.url} (was port ${moved.from ?? 'none'}). Its next deployment publishes the new port.`);
          return 0;
        });
      }
      break;
    case 'data':
      if (sub === 'list') return withPool(config, (pool) => dataList(pool, rest));
      break;
    case 'lease':
      if (sub === 'recover') return withPool(config, (pool) => leaseRecover(pool, rest));
      break;
    case 'backup':
      if (sub === 'verify' && rest[0]) {
        const problems = verifyBackup(path.resolve(rest[0]));
        console.log(problems.length === 0 ? 'Backup intact.' : `Backup NOT intact:\n- ${problems.join('\n- ')}`);
        return problems.length === 0 ? 0 : 1;
      }
      if (sub) {
        return withPool(config, async (pool) => {
          const { dir, manifest } = await createBackup(pool, config, sub, new Date(), person());
          const bytes = Object.values(manifest.files).reduce((total, file) => total + file.bytes, 0);
          console.log(`Backup written to ${dir}: ${Object.keys(manifest.files).length} files, ${(bytes / 1024 ** 2).toFixed(1)} MB, ${manifest.events.count} events.`);
          return 0;
        });
      }
      break;
    case 'restore':
      if (sub) return restore(config, sub);
      break;
    case 'events':
      if (sub === 'verify') {
        return withPool(config, async (pool) => {
          const result = await verifyChain(pool);
          console.log(result.ok ? `Event chain intact: ${result.events} events.` : `Event chain BROKEN at event ${result.brokenAt}: ${result.reason} (${result.events} events verified before it).`);
          return result.ok ? 0 : 1;
        });
      }
      break;
    case 'evidence':
      if (sub === 'verify' && rest[0]) {
        const dir = path.join(config.dataDir, 'evidence', rest[0]);
        const bad = verifyEvidence(dir);
        if (bad.length === 0) {
          console.log(`Evidence of ${rest[0]} matches its manifest.`);
          return 0;
        }
        // Files removed by retention are not a tampered package: the database says when they went, and keeps their hashes.
        return withPool(config, async (pool) => {
          const removal = await evidenceRemoval(pool, rest[0]!);
          const kept = bad.filter((file) => fs.existsSync(path.join(dir, file)));
          if (removal && removal.remaining === 0 && kept.length === 0) {
            console.log(`Evidence of ${rest[0]}: its ${removal.files} file(s) were removed by retention on ${at(removal.removedAt)} UTC. The manifest and the database keep the hash of each one.`);
            return 0;
          }
          console.log(`Evidence of ${rest[0]} does NOT match its manifest: ${bad.join(', ')}`);
          return 1;
        });
      }
      break;
    case 'retention':
      if (sub === 'plan' || sub === 'apply') return withPool(config, (pool) => retention(config, pool, sub, rest));
      break;
    case 'sweep':
      return withPool(config, async (pool) => {
        const { expired, overdue } = await expireLeases(pool, new Date(), person());
        for (const lease of expired) console.log(`expired  lease ${lease.leaseId} on ${lease.kind}:${lease.targetId} (holder ${lease.holder.id})`);
        for (const lease of overdue) console.log(`overdue  lease ${lease.leaseId} on ${lease.kind}:${lease.targetId} (holder ${lease.holder.id})`);
        const requests = await expireDeploymentRequests(pool, new Date(), person());
        for (const request of requests) console.log(`expired  deployment request ${request.id}: nobody claimed it; its QA waits for you in ${request.approvalId}`);
        const retries = await releaseDueRetries(pool, new Date(), person());
        for (const id of retries) console.log(`retry    ${id}: its retry is due, back in the queue`);
        if (expired.length + overdue.length + requests.length + retries.length === 0) console.log('Nothing to expire.');
        return 0;
      });
  }
  console.log(USAGE);
  return 1;
}

main(process.argv.slice(2)).then(
  (code) => {
    process.exitCode = code;
  },
  (error: unknown) => {
    console.error(error instanceof Error ? error.message : error);
    process.exitCode = 1;
  },
);

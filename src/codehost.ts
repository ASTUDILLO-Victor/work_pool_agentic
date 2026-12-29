// The code host of a project in the life of a QA run (WP-ADR-052). A merge request is tested at
// exactly the commit the host names as its head, fetched with the read token of the project. The
// artifacts of the CI jobs of that commit join the evidence. The verdict goes back to the merge request
// as one comment, only when the profile asks for it. Nothing here can fail a QA run: what the host
// does not give is noted, and the run goes on.
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { GitLabHost } from './codehost/gitlab.ts';
import { DEFAULT_ARTIFACT_MEGABYTES, DEFAULT_CODE_HOST_SECRET, type CodeHost, type CodeHostKind, type CodeHostProfile, type MergeRequest } from './codehost/types.ts';
import { REPO_ROOT } from './config.ts';
import type { Pool } from './db/pool.ts';
import { emit, tx, type Actor } from './events.ts';
import { git, headSha } from './git.ts';
import type { HandlerContext } from './handlers/context.ts';
import { requireProject, type Project } from './projects.ts';
import type { WorkItem } from './queue.ts';
import { configuredSecrets, redact, resolveSecrets } from './secrets.ts';
import { queueQa, RequestError, type QueuedQa } from './submit.ts';
import { renderTemplate, templateProblems } from './tracker/template.ts';
import { gitFromSource, isRemoteUrl } from './upstream.ts';

export type CodeHostFactory = (profile: CodeHostProfile) => CodeHost;

/** The host of a profile, with its token read from the secret file (WP-ADR-043). No agent ever gets it. */
export const codeHostFor: CodeHostFactory = (profile) => {
  const name = profile.secret ?? DEFAULT_CODE_HOST_SECRET[profile.kind];
  return new GitLabHost(profile, resolveSecrets([name])[name]!);
};

/** The merge request a QA item tests (envelope.merge_request), as it was when the item was queued. */
export interface MergeRequestRef {
  host: CodeHostKind;
  iid: number;
  head_sha: string;
  url: string;
  title: string;
  target_branch: string;
}

export function mergeRequestOf(item: Pick<WorkItem, 'envelope'>): MergeRequestRef | null {
  return (item.envelope.merge_request as MergeRequestRef | undefined) ?? null;
}

/** The branch of the harness clone that holds the head of a merge request. */
export const mergeRequestBranch = (iid: number): string => `mr/${iid}`;

export interface QueuedMergeRequestQa extends QueuedQa {
  mergeRequest: MergeRequest;
  branch: string;
}

/**
 * Queues QA of a merge request at the head the host names. The commit is fetched from the team's
 * server with the read token and compared with what the host said: if the merge request moved between
 * the two, it is asked again. The same head queued twice is the same item; a newer head supersedes
 * what is still pending of the older one (WP-ADR-038).
 */
export async function queueQaForMergeRequest(db: Pool, request: { projectId: string; iid: number; goal?: string; queueClass?: string }, now: Date, actor: Actor, hosts: CodeHostFactory = codeHostFor): Promise<QueuedMergeRequestQa> {
  const { iid } = request;
  if (!Number.isInteger(iid) || iid <= 0) throw new RequestError('A merge request is named by its number.');
  const project = await requireProject(db, request.projectId);
  const { codeHost, upstream, repo, defaultBranch } = project.profile;
  if (!codeHost) throw new RequestError(`Project ${project.id} declares no code host: add "codeHost" to its profile.`);
  if (!project.profile.qa) throw new RequestError(`Project ${project.id} has no QA profile.`);
  if (!upstream || !isRemoteUrl(upstream.source)) throw new RequestError(`Project ${project.id} does not read its base from the team's server, so the commits of a merge request cannot be fetched: its repository.source must be the address of the server.`);

  const host = hosts(codeHost);
  let found = await host.mergeRequest(iid);
  if (!found) throw new RequestError(`The project has no merge request !${iid} in ${codeHost.url}.`);
  if (found.state !== 'opened') throw new RequestError(`Merge request !${iid} is ${found.state}: there is nothing to test before it merges.`);
  if (!found.sameProject) throw new RequestError(`Merge request !${iid} comes from another project (a fork): the harness tests only branches of the project itself.`);
  if (found.targetBranch !== defaultBranch) throw new RequestError(`Merge request !${iid} targets ${found.targetBranch}; project ${project.id} mirrors ${defaultBranch}.`);

  const kept = `refs/harness/mr/${iid}`;
  const fetchHead = (): string => {
    gitFromSource(repo, upstream, 'fetch', '-q', '--no-tags', upstream.source, `+${host.headRef(iid)}:${kept}`);
    return headSha(repo, kept);
  };
  let fetched = fetchHead();
  if (fetched !== found.headSha) {
    // It moved between asking the host and fetching: ask both again, once.
    found = (await host.mergeRequest(iid)) ?? found;
    fetched = fetchHead();
    if (fetched !== found.headSha) throw new RequestError(`Merge request !${iid} is moving: the host names ${found.headSha.slice(0, 12)} as its head and its branch is at ${fetched.slice(0, 12)}. Try again in a moment.`);
  }
  const branch = mergeRequestBranch(iid);
  git(repo, 'update-ref', `refs/heads/${branch}`, fetched);
  const reference: MergeRequestRef = { host: codeHost.kind, iid, head_sha: fetched, url: found.url, title: found.title, target_branch: found.targetBranch };
  const queued = await queueQa(db, { projectId: project.id, branch, goal: request.goal?.trim() || found.title || `Merge request !${iid}`, ...(request.queueClass ? { queueClass: request.queueClass } : {}), fields: { merge_request: reference } }, now, actor);
  return { ...queued, mergeRequest: found, branch };
}

export interface EvidenceFile {
  name: string;
  kind: string;
  content: string | Buffer;
}

const fileName = (text: string): string => text.replace(/[^A-Za-z0-9._-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 60) || 'job';

/**
 * What the CI of the host adds to the evidence of a QA run of a merge request: the jobs of the tested
 * commit and the artifacts of the jobs the profile names, each downloaded by the id of its job. Never
 * throws: what could not be had is written down in a note that travels with the evidence.
 */
export async function ciEvidence(ctx: Pick<HandlerContext, 'log' | 'codeHosts'>, project: Project, item: WorkItem, commit: string): Promise<EvidenceFile[]> {
  const profile = project.profile.codeHost;
  const wanted = profile?.artifacts?.jobs ?? [];
  if (!profile || wanted.length === 0 || !mergeRequestOf(item)) return [];
  const files: EvidenceFile[] = [];
  const notes: string[] = [];
  const maxBytes = (profile.artifacts?.maxMegabytes ?? DEFAULT_ARTIFACT_MEGABYTES) * 1024 * 1024;
  try {
    const host = (ctx.codeHosts ?? codeHostFor)(profile);
    const jobs = await host.jobs(commit);
    if (jobs.length === 0) notes.push(`The host has no pipeline for ${commit.slice(0, 12)}.`);
    else files.push({ name: 'ci/jobs.json', kind: 'ci-jobs', content: `${JSON.stringify(jobs, null, 2)}\n` });
    for (const name of jobs.length > 0 ? wanted : []) {
      // A job that ran again keeps its name: the newest one is the one that counts.
      const job = jobs.filter((entry) => entry.name === name).sort((a, b) => b.id - a.id)[0];
      if (!job) {
        notes.push(`The pipeline ${jobs[0]!.pipelineId} has no job named "${name}".`);
        continue;
      }
      try {
        const archive = job.artifactsBytes === null ? null : await host.artifacts(job.id, maxBytes);
        if (archive) files.push({ name: `ci/${fileName(name)}-${job.id}.zip`, kind: 'ci-artifacts', content: archive });
        else notes.push(`The job "${name}" (${job.id}, ${job.status}) kept no artifacts.`);
      } catch (error) {
        notes.push(`The artifacts of the job "${name}" (${job.id}) were not kept: ${(error as Error).message}`);
      }
    }
  } catch (error) {
    notes.push(`The CI of the host could not be read: ${(error as Error).message}`);
  }
  if (notes.length > 0) {
    ctx.log(`${item.id}: ${notes.join(' ')}`);
    files.push({ name: 'ci/notes.txt', kind: 'ci-notes', content: `${redact(notes.join('\n'), configuredSecrets())}\n` });
  }
  return files;
}

/** The template of the comment a project gets when it declares none: English Markdown. */
export const DEFAULT_VERDICT_TEMPLATE = path.join(REPO_ROOT, 'templates', 'codehost', 'verdict.en.md');
const MAX_FAILURES = 20;

export interface VerdictFacts {
  verdict: string;
  commit: string;
  /** How the tests went, in a few words. */
  counts: string;
  level: string;
  manifestSha256: string;
  /** Names of the failed tests. */
  failures: string[];
  environment: string;
  suiteKind: string;
  suiteRef: string;
}

/** A name shown inside a code span: it can neither close the span nor call anyone. */
const inCode = (text: string): string => text.replace(/\s+/g, ' ').replace(/`/g, "'").trim().slice(0, 200);

/** What a verdict template can use. The README lists the names. */
export function verdictData(facts: VerdictFacts, item: string, currentHead: string | null): Record<string, unknown> {
  const listed = facts.failures.slice(0, MAX_FAILURES).map((name) => ({ name: inCode(name) }));
  return {
    verdict: facts.verdict,
    passed: facts.verdict === 'PASSED' || facts.verdict === 'PASSED_WITH_WARNINGS',
    commit: facts.commit.slice(0, 12),
    commitFull: facts.commit,
    counts: facts.counts,
    level: facts.level,
    environment: facts.environment,
    suiteKind: facts.suiteKind,
    suiteRef: facts.suiteRef.slice(0, 12),
    manifest: facts.manifestSha256.slice(0, 12),
    item,
    failures: listed,
    hasFailures: listed.length > 0,
    more: facts.failures.length - listed.length,
    moved: currentHead !== null && currentHead !== facts.commit,
    currentHead: currentHead ? currentHead.slice(0, 12) : '',
  };
}

const SAMPLE_VERDICT_DATA = verdictData(
  { verdict: 'FAILED', commit: '1'.repeat(40), counts: '8 of 9 tests passed', level: 'MACHINE_VERIFIED', manifestSha256: '2'.repeat(64), failures: Array.from({ length: MAX_FAILURES + 1 }, (_, index) => `test ${index}`), environment: 'qa-environment', suiteKind: 'node-test', suiteRef: '3'.repeat(40) },
  'WI-00000000-000000',
  '4'.repeat(40),
);

export function readVerdictTemplate(file: string | undefined): string {
  const source = file === undefined ? DEFAULT_VERDICT_TEMPLATE : path.isAbsolute(file) ? file : path.join(REPO_ROOT, file);
  if (!fs.existsSync(source)) throw new Error(`The template of the verdict comment ${source} does not exist.`);
  return fs.readFileSync(source, 'utf8').replace(/^﻿/, '');
}

/** Why a template cannot produce a comment. Empty when it can. */
export function verdictTemplateProblems(template: string): string[] {
  const problems = templateProblems(template, SAMPLE_VERDICT_DATA);
  if (problems.length > 0) return problems;
  return renderTemplate(template, SAMPLE_VERDICT_DATA).trim() ? [] : ['what it renders is empty'];
}

/**
 * Publishes the verdict of a QA run on the merge request it tested, when the profile says
 * `feedback: comment`. The comment holds only what the harness computed: the verdict, the commit, the
 * counts, the names of the failed tests. It says so when the merge request has moved on since. Never
 * throws: a comment that could not be written leaves an event, and the verdict stands in the harness.
 */
export async function publishVerdict(ctx: Pick<HandlerContext, 'db' | 'now' | 'log' | 'workerId' | 'codeHosts'>, project: Project, item: WorkItem, facts: VerdictFacts): Promise<void> {
  const profile = project.profile.codeHost;
  const reference = mergeRequestOf(item);
  if (!profile || !reference || profile.feedback !== 'comment') return;
  const actor: Actor = { kind: 'system', id: ctx.workerId };
  const record = (type: string, payload: Record<string, unknown>): Promise<void> =>
    tx(ctx.db, async (client) => emit(client, { type, actor, occurredAt: ctx.now(), projectId: project.id, workItemId: item.id, payload: { host: profile.kind, merge_request: reference.iid, commit: facts.commit, verdict: facts.verdict, ...payload } }));
  try {
    const host = (ctx.codeHosts ?? codeHostFor)(profile);
    const current = await host.mergeRequest(reference.iid);
    const text = redact(renderTemplate(readVerdictTemplate(profile.feedbackTemplate), verdictData(facts, item.id, current?.headSha ?? null)).trim(), configuredSecrets());
    const { url } = await host.comment({ iid: reference.iid, url: reference.url }, text);
    await record('codehost.feedback_published', { url, sha256: crypto.createHash('sha256').update(text).digest('hex') });
    ctx.log(`${item.id}: the verdict was published on merge request !${reference.iid} (${url})`);
  } catch (error) {
    const reason = redact((error as Error).message, configuredSecrets()).slice(0, 500);
    ctx.log(`${item.id}: the verdict could not be published on merge request !${reference.iid}: ${reason}`);
    await record('codehost.feedback_failed', { reason }).catch(() => undefined);
  }
}

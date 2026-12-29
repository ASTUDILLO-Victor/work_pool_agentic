// The code host of a project (WP-ADR-052): the GitLab adapter against a stand-in server, a merge
// request queued for QA at the head the host names, the artifacts of its CI kept with the evidence,
// and the verdict written back only when the profile asks for it.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import path from 'node:path';
import { after, afterEach, before, beforeEach, describe, test } from 'node:test';
import { createApiServer } from '../src/api/server.ts';
import { ciEvidence, mergeRequestOf, publishVerdict, queueQaForMergeRequest, verdictTemplateProblems, DEFAULT_VERDICT_TEMPLATE, type CodeHostFactory, type VerdictFacts } from '../src/codehost.ts';
import { GitLabHost } from '../src/codehost/gitlab.ts';
import { CodeHostError, codeHostProfileProblems, type CodeHostProfile } from '../src/codehost/types.ts';
import type { Pool } from '../src/db/pool.ts';
import { git, headSha } from '../src/git.ts';
import type { Subject } from '../src/handlers/followups.ts';
import { handleQa } from '../src/handlers/qa.ts';
import { profileProblems } from '../src/profile-file.ts';
import { upsertProject } from '../src/projects.ts';
import { FakeProvider } from '../src/provider/fake.ts';
import type { DeployAdapter, DeployResult, SuiteAdapter, SuiteResult, Verification } from '../src/qa/adapters.ts';
import { verifyEvidence } from '../src/qa/evidence.ts';
import { upsertResource } from '../src/qa/resources.ts';
import { claimNext, getWorkItem, type WorkItem } from '../src/queue.ts';
import { RequestError } from '../src/submit.ts';
import { openTestPool, resetTables } from './helpers/db.ts';
import { logFileIn, publish, startGitServer, type GitServer } from './helpers/git-server.ts';
import { context, makeProject, type TestProject } from './helpers/project.ts';

const TOKEN = 'fakeGitLabTokenForTests0123456789abcdef';
const READ_TOKEN = 'read-only-token-for-tests-0123456789';
const READ_USER = 'deploy-token-7';
const PROJECT = '/api/v4/projects/team%2Fapp';

interface FakeJob {
  id: number;
  name: string;
  stage: string;
  status: string;
  artifacts?: Buffer;
}

/** A GitLab that keeps what it is sent: enough of the REST API for the adapter, nothing else. */
class FakeGitLab {
  readonly mergeRequests = new Map<number, Record<string, unknown>>();
  readonly files = new Map<number, string[]>();
  readonly pipelines: Array<{ id: number; sha: string; jobs: FakeJob[] }> = [];
  readonly notes: Array<{ iid: number; body: string }> = [];
  readonly requests: Array<{ method: string; path: string; token: string | undefined }> = [];
  /** Downloads answer with the address of a storage, as a server with object storage does. */
  redirectDownloads = false;
  storage = '';
  refuseNotes = false;
  redirect = false;
  private readonly server = http.createServer((request, response) => this.handle(request, response));
  url = '';

  async start(): Promise<void> {
    await new Promise<void>((resolve) => this.server.listen(0, '127.0.0.1', resolve));
    this.url = `http://127.0.0.1:${(this.server.address() as AddressInfo).port}`;
    this.storage = `${this.url}/storage`;
  }

  async stop(): Promise<void> {
    this.server.closeAllConnections();
    await new Promise((resolve) => this.server.close(resolve));
  }

  reset(): void {
    this.mergeRequests.clear();
    this.files.clear();
    this.pipelines.length = 0;
    this.notes.length = 0;
    this.requests.length = 0;
    this.redirectDownloads = false;
    this.storage = `${this.url}/storage`;
    this.refuseNotes = false;
    this.redirect = false;
  }

  open(iid: number, sha: string, fields: Record<string, unknown> = {}): void {
    this.mergeRequests.set(iid, {
      iid, title: 'Round prices half up', state: 'opened', draft: false, source_branch: 'feature/rounding', target_branch: 'main', sha,
      diff_refs: { base_sha: 'b'.repeat(40), head_sha: sha, start_sha: 'b'.repeat(40) }, web_url: `${this.url}/team/app/-/merge_requests/${iid}`, source_project_id: 1, target_project_id: 1, ...fields,
    });
  }

  private handle(request: http.IncomingMessage, response: http.ServerResponse): void {
    const chunks: Buffer[] = [];
    request.on('data', (chunk: Buffer) => chunks.push(chunk));
    request.on('end', () => {
      const url = new URL(request.url ?? '/', this.url);
      const token = request.headers['private-token'] as string | undefined;
      this.requests.push({ method: request.method ?? '', path: `${url.pathname}${url.search}`, token });
      const send = (status: number, json?: unknown, headers: Record<string, string> = {}) => {
        response.writeHead(status, { 'content-type': 'application/json', ...headers });
        response.end(json === undefined ? '' : JSON.stringify(json));
      };
      // The storage signs its own addresses: it is read without the token of the API.
      const stored = /^\/storage\/(\d+)$/.exec(url.pathname);
      if (stored) {
        const job = this.pipelines.flatMap((pipeline) => pipeline.jobs).find((entry) => entry.id === Number(stored[1]));
        response.writeHead(200, { 'content-type': 'application/zip' });
        response.end(job?.artifacts ?? Buffer.alloc(0));
        return;
      }
      if (this.redirect) return send(302, undefined, { location: 'http://127.0.0.1:1/elsewhere' });
      if (token !== TOKEN) return send(401, { message: '401 Unauthorized' });
      if (request.method === 'GET' && url.pathname === '/api/v4/user') return send(200, { id: 9, username: 'qa-bot' });
      if (!url.pathname.startsWith(PROJECT)) return send(404, { message: '404 Project Not Found' });
      const rest = url.pathname.slice(PROJECT.length);
      if (request.method === 'GET' && rest === '') return send(200, { id: 125, path_with_namespace: 'team/app', web_url: `${this.url}/team/app` });

      const single = /^\/merge_requests\/(\d+)$/.exec(rest);
      if (request.method === 'GET' && single) {
        const found = this.mergeRequests.get(Number(single[1]));
        return found ? send(200, found) : send(404, { message: '404 Not found' });
      }
      const diffs = /^\/merge_requests\/(\d+)\/diffs$/.exec(rest);
      if (request.method === 'GET' && diffs) {
        const all = this.files.get(Number(diffs[1])) ?? [];
        const page = Number(url.searchParams.get('page') ?? '1');
        const size = Number(url.searchParams.get('per_page') ?? '20');
        return send(200, all.slice((page - 1) * size, page * size).map((file) => ({ old_path: file, new_path: file, diff: '@@' })));
      }
      const notes = /^\/merge_requests\/(\d+)\/notes$/.exec(rest);
      if (request.method === 'POST' && notes) {
        if (this.refuseNotes) return send(403, { message: '403 Forbidden' });
        this.notes.push({ iid: Number(notes[1]), body: String((JSON.parse(Buffer.concat(chunks).toString('utf8')) as { body: unknown }).body) });
        return send(201, { id: 4000 + this.notes.length, body: 'kept' });
      }
      if (request.method === 'GET' && rest === '/pipelines') {
        const of = this.pipelines.filter((pipeline) => pipeline.sha === url.searchParams.get('sha')).sort((a, b) => b.id - a.id);
        return send(200, of.slice(0, Number(url.searchParams.get('per_page') ?? '20')).map((pipeline) => ({ id: pipeline.id, sha: pipeline.sha, status: 'success' })));
      }
      const jobs = /^\/pipelines\/(\d+)\/jobs$/.exec(rest);
      if (request.method === 'GET' && jobs) {
        const pipeline = this.pipelines.find((entry) => entry.id === Number(jobs[1]));
        return send(200, (pipeline?.jobs ?? []).map((job) => ({ id: job.id, name: job.name, stage: job.stage, status: job.status, web_url: `${this.url}/team/app/-/jobs/${job.id}`, ...(job.artifacts ? { artifacts_file: { filename: 'artifacts.zip', size: job.artifacts.length } } : {}) })));
      }
      const download = /^\/jobs\/(\d+)\/artifacts$/.exec(rest);
      if (request.method === 'GET' && download) {
        const job = this.pipelines.flatMap((pipeline) => pipeline.jobs).find((entry) => entry.id === Number(download[1]));
        if (!job?.artifacts) return send(404, { message: '404 Not Found' });
        if (this.redirectDownloads) return send(302, undefined, { location: `${this.storage}/${job.id}` });
        response.writeHead(200, { 'content-type': 'application/zip', 'content-length': String(job.artifacts.length) });
        response.end(job.artifacts);
        return;
      }
      return send(404, { message: '404 Not Found' });
    });
  }
}

const gitlab = new FakeGitLab();
const hostProfile = (overrides: Partial<CodeHostProfile> = {}): CodeHostProfile => ({ kind: 'gitlab', url: gitlab.url, project: 'team/app', ...overrides });
const host = (overrides: Partial<CodeHostProfile> = {}, token = TOKEN) => new GitLabHost(hostProfile(overrides), token, 5_000);
const HEAD = 'a'.repeat(40);

before(async () => {
  await gitlab.start();
});
after(async () => {
  await gitlab.stop();
});

describe('the GitLab adapter', () => {
  beforeEach(() => gitlab.reset());

  test('a merge request is read as the host has it now: its head, its branches, its state', async () => {
    gitlab.open(7, HEAD);
    assert.deepEqual(await host().mergeRequest(7), { iid: 7, title: 'Round prices half up', state: 'opened', draft: false, sourceBranch: 'feature/rounding', targetBranch: 'main', headSha: HEAD, url: `${gitlab.url}/team/app/-/merge_requests/7`, sameProject: true });
    assert.equal(await host().mergeRequest(8), null);
    assert.equal(gitlab.requests[0]!.path, `${PROJECT}/merge_requests/7`, 'the path of the project travels encoded');
    assert.equal(host().headRef(7), 'refs/merge-requests/7/head');

    gitlab.open(9, HEAD, { state: 'merged', work_in_progress: true, source_project_id: 2, sha: 'c'.repeat(40) });
    const other = (await host().mergeRequest(9))!;
    assert.deepEqual([other.state, other.draft, other.sameProject, other.headSha], ['merged', true, false, HEAD], 'the head is the one of its diff, and a branch of another project is a fork');
    gitlab.open(10, '', { diff_refs: null, sha: null });
    await assert.rejects(host().mergeRequest(10), /has not prepared the merge request !10 yet/);
  });

  test('the files of a merge request are read page by page', async () => {
    gitlab.open(7, HEAD);
    gitlab.files.set(7, Array.from({ length: 230 }, (_, index) => `src/file-${index}.js`));
    const files = await host().changedFiles(7);
    assert.equal(files.length, 230);
    assert.deepEqual([files[0], files[229]], ['src/file-0.js', 'src/file-229.js']);
    assert.equal(gitlab.requests.filter((request) => request.path.includes('/diffs')).length, 3);
    gitlab.files.set(8, []);
    assert.deepEqual(await host().changedFiles(8), []);
  });

  test('the jobs are the ones of the newest pipeline of the commit, and artifacts are asked for by job', async () => {
    const archive = Buffer.from('PK\u0003\u0004 not really a zip, but bytes all the same \u0000ÿ', 'latin1');
    gitlab.pipelines.push({ id: 50, sha: HEAD, jobs: [{ id: 500, name: 'unit-tests', stage: 'test', status: 'failed' }] });
    gitlab.pipelines.push({ id: 51, sha: HEAD, jobs: [{ id: 510, name: 'unit-tests', stage: 'test', status: 'success', artifacts: archive }, { id: 511, name: 'lint', stage: 'test', status: 'success' }] });
    gitlab.pipelines.push({ id: 52, sha: 'c'.repeat(40), jobs: [{ id: 520, name: 'unit-tests', stage: 'test', status: 'success' }] });

    const jobs = await host().jobs(HEAD);
    assert.deepEqual(jobs.map((job) => [job.id, job.name, job.status, job.pipelineId, job.artifactsBytes]), [[510, 'unit-tests', 'success', 51, archive.length], [511, 'lint', 'success', 51, null]]);
    assert.deepEqual(await host().jobs('d'.repeat(40)), [], 'a commit without a pipeline has no jobs');

    assert.deepEqual(await host().artifacts(510, 1024), archive);
    assert.equal(await host().artifacts(511, 1024), null, 'a job that kept nothing');
    await assert.rejects(host().artifacts(510, 10), /take \d+ bytes; the limit is 10/);

    gitlab.redirectDownloads = true;
    gitlab.requests.length = 0;
    assert.deepEqual(await host().artifacts(510, 1024), archive, 'the address of the storage is followed');
    const toStorage = gitlab.requests.find((request) => request.path === '/storage/510')!;
    assert.equal(toStorage.token, undefined, 'and the token stays behind');
    await assert.rejects(host().artifacts(510, 10), /more than 10 bytes, the limit/, 'a download that does not say its size is cut at the limit');
    gitlab.storage = 'http://storage.example.com/bucket';
    await assert.rejects(host().artifacts(510, 1024), /to an address the harness does not read/, 'never over plain http to another machine');
  });

  test('a comment is written on the merge request and its address returned', async () => {
    gitlab.open(7, HEAD);
    const written = await host().comment({ iid: 7, url: `${gitlab.url}/team/app/-/merge_requests/7` }, '**QA PASSED**');
    assert.deepEqual(gitlab.notes, [{ iid: 7, body: '**QA PASSED**' }]);
    assert.equal(written.url, `${gitlab.url}/team/app/-/merge_requests/7#note_4001`);
    gitlab.refuseNotes = true;
    await assert.rejects(host().comment({ iid: 7, url: 'x' }, 'again'), /GitLab refused to comment on the merge request !7 \(HTTP 403\)\. This token may not do that in the project\. 403 Forbidden/);
  });

  test('a token that is not accepted is said without showing it; a redirect is never followed with it', async () => {
    assert.deepEqual(await host().probe(), { user: 'qa-bot', project: { id: '125', name: 'team/app', url: `${gitlab.url}/team/app` } });
    const refused = await host({}, 'another-token-000000000000').probe().then(() => null, (error: Error) => error);
    assert.ok(refused instanceof CodeHostError);
    assert.match(refused.message, /GitLab refused to identify the account of the token \(HTTP 401\)\. The token was not accepted\./);
    assert.ok(!refused.message.includes('another-token-000000000000'));
    assert.ok(gitlab.requests.every((request) => !request.path.includes(TOKEN)), 'never in an address');

    gitlab.redirect = true;
    gitlab.requests.length = 0;
    await assert.rejects(host().mergeRequest(7), /HTTP 302\)\. The server redirected the request; check the URL of the code host/);
    assert.equal(gitlab.requests.length, 1, 'asked once, and not wherever it pointed');
    assert.throws(() => new GitLabHost(hostProfile({ url: 'http://gitlab.example.com' }), TOKEN), /must be https \(plain http only for a loopback address\)/);
    assert.throws(() => new GitLabHost(hostProfile(), '  '), /token of the code host is empty/);
    await assert.rejects(new GitLabHost(hostProfile({ url: 'http://127.0.0.1:9' }), TOKEN, 2_000).mergeRequest(7), /GitLab did not answer \(GET .*merge_requests\/7\)/);
  });
});

describe('the code host block of a profile', () => {
  test('a server and a project; what the harness may write there is said, never assumed', () => {
    assert.deepEqual(codeHostProfileProblems({ kind: 'gitlab', url: 'https://gitlab.example.com', project: 'team/app' }), []);
    assert.deepEqual(codeHostProfileProblems({ kind: 'gitlab', url: 'https://gitlab.example.com', project: '125', secret: 'APP_GITLAB_TOKEN', feedback: 'comment', feedbackTemplate: 'verdict.es.md', artifacts: { jobs: ['unit-tests'], maxMegabytes: 20 } }), []);
    const text = (value: unknown) => codeHostProfileProblems(value).join('\n');
    assert.match(text({ kind: 'github', url: 'https://github.example.com', project: 'a/b' }), /codeHost needs kind \(gitlab\), url and project/);
    assert.match(text({ kind: 'gitlab', url: 'http://gitlab.example.com', project: 'a/b' }), /codeHost\.url must be https/);
    assert.match(text({ kind: 'gitlab', url: 'https://gitlab.example.com', project: 'a/b', feedback: 'always' }), /codeHost\.feedback is none .* or comment/);
    assert.match(text({ kind: 'gitlab', url: 'https://gitlab.example.com', project: 'a/b', secret: 'glpat-x' }), /codeHost\.secret is the name of a secret/);
    assert.match(text({ kind: 'gitlab', url: 'https://gitlab.example.com', project: 'a/b', artifacts: { jobs: [] } }), /codeHost\.artifacts is \{ jobs, maxMegabytes\? \}/);
    assert.match(text({ kind: 'gitlab', url: 'https://gitlab.example.com', project: 'a/b', artifacts: { jobs: ['x'], maxMegabytes: 5000 } }), /codeHost\.artifacts/);
    assert.ok(profileProblems({ id: 'shop', codeHost: { kind: 'gitlab', url: 'ftp://x', project: 'a/b' } }).some((problem) => problem.startsWith('codeHost.url')), 'checked with the rest of the profile');

    assert.deepEqual(verdictTemplateProblems(fs.readFileSync(DEFAULT_VERDICT_TEMPLATE, 'utf8')), []);
    assert.match(verdictTemplateProblems('QA {{verdict}} by {{author}}').join('\n'), /it uses \{\{author\}\}, which the harness does not provide/);
  });
});

// --- with the database: a merge request through QA ----------------------------------------------

type QaPieces = { deploy: DeployAdapter; suite: SuiteAdapter };

const fakeQa = (result: Partial<SuiteResult> = {}): QaPieces => ({
  deploy: {
    name: 'fake-deploy',
    deploy: async (): Promise<DeployResult> => ({ ok: true, durationMs: 1, outputTail: '' }),
    verify: async (_, commit): Promise<Verification> => ({ ready: true, level: 'MACHINE_VERIFIED', reportedCommit: commit, version: { commit } }),
    healthy: async () => true,
    logs: async () => 'fake container logs',
  },
  suite: { name: 'fake-suite', run: async (): Promise<SuiteResult> => ({ exitCode: 0, total: 3, passed: 3, failed: 0, skipped: 0, failures: [], reports: [], output: 'all good', durationMs: 1, ...result }) },
});

describe('a merge request through QA', () => {
  let pool: Pool;
  let project: TestProject;
  let gitServer: GitServer;
  let mate: string;
  let bare: string;
  let head: string;
  let saved: string | undefined;
  const hosts: CodeHostFactory = (profile) => new GitLabHost(profile, TOKEN, 5_000);
  const OWNER = { kind: 'human' as const, id: 'owner' };

  /** A teammate adds a commit to the branch of the merge request and pushes it. */
  function teammatePushes(text: string): string {
    fs.appendFileSync(path.join(mate, 'src', 'money.js'), `\n// ${text}\n`);
    git(mate, 'commit', '-q', '-am', text);
    const sha = headSha(mate);
    publish(mate, bare, { 'refs/merge-requests/7/head': sha, 'refs/heads/feature/rounding': sha });
    return sha;
  }

  const setProfile = async (codeHost: Partial<CodeHostProfile> | null, extra: Record<string, unknown> = {}): Promise<void> => {
    const { codeHost: _, ...rest } = project.profile;
    project.profile = { ...rest, upstream: { source: gitServer.url, ref: 'refs/heads/main', auth: { secret: 'TEAM_READ_TOKEN', user: READ_USER } }, ...(codeHost ? { codeHost: hostProfile(codeHost) } : {}), ...extra };
    await upsertProject(pool, 'demo', project.profile, new Date());
  };

  before(async () => {
    pool = await openTestPool();
  });
  after(async () => {
    await pool.end();
  });
  beforeEach(async () => {
    gitlab.reset();
    await resetTables(pool);
    project = await makeProject(pool, 'demo', {
      qa: { suite: { kind: 'node-test', repo: 'unused', ref: 'pinned-ref' }, environment: { resourceId: 'qa-demo', composeFile: 'compose.qa.yaml', port: 1, readyPath: '/health/ready', versionPath: '/version', readyTimeoutSeconds: 1 } },
    });
    await upsertResource(pool, { id: 'qa-demo', projectId: 'demo', url: 'http://fake', baselineSha: null }, new Date());
    bare = path.join(project.dir, 'server.git');
    publish(project.repo, bare, { 'refs/heads/main': headSha(project.repo, 'main') });
    // The teammate's branch is made in a clone of the server: the clone of the harness does not hold its commits.
    mate = path.join(project.dir, 'mate');
    git(project.dir, 'clone', '-q', '--no-checkout', bare, mate);
    git(mate, 'checkout', '-q', '-b', 'feature/rounding', 'origin/main');
    head = teammatePushes('round half up');
    gitServer = await startGitServer(bare, logFileIn(project.dir), { user: READ_USER, token: READ_TOKEN });
    fs.writeFileSync(path.join(project.dir, 'read-token.txt'), `${READ_TOKEN}\n`);
    saved = process.env.HARNESS_SECRET_TEAM_READ_TOKEN_FILE;
    process.env.HARNESS_SECRET_TEAM_READ_TOKEN_FILE = path.join(project.dir, 'read-token.txt');
    await setProfile({});
    gitlab.open(7, head);
  });
  afterEach(async () => {
    if (saved === undefined) delete process.env.HARNESS_SECRET_TEAM_READ_TOKEN_FILE;
    else process.env.HARNESS_SECRET_TEAM_READ_TOKEN_FILE = saved;
    await gitServer.stop();
    project.cleanup();
  });

  test('QA is queued for exactly the head the host names, fetched with the read token', async () => {
    assert.throws(() => git(project.repo, 'cat-file', '-e', `${head}^{commit}`), 'the clone of the harness does not hold the teammate\'s commit yet');
    const queued = await queueQaForMergeRequest(pool, { projectId: 'demo', iid: 7 }, new Date(), OWNER, hosts);
    assert.deepEqual([queued.created, queued.commit, queued.branch, queued.mergeRequest.title], [true, head, 'mr/7', 'Round prices half up']);
    assert.equal(headSha(project.repo, 'refs/heads/mr/7'), head, 'its head is kept as a branch of the clone');
    assert.ok(gitServer.requests().every((request) => request.signed === 'yes'), 'read with the token of the project, never with a person\'s credentials');

    const item = (await getWorkItem(pool, queued.id))!;
    const subject = item.envelope.subject as Subject;
    assert.deepEqual([item.type, item.envelope.goal, subject.branch, subject.commit, subject.base], ['qa', 'Round prices half up', 'mr/7', head, headSha(project.repo, 'main')]);
    assert.deepEqual(mergeRequestOf(item), { host: 'gitlab', iid: 7, head_sha: head, url: `${gitlab.url}/team/app/-/merge_requests/7`, title: 'Round prices half up', target_branch: 'main' });

    const again = await queueQaForMergeRequest(pool, { projectId: 'demo', iid: 7, goal: 'another wording' }, new Date(), OWNER, hosts);
    assert.deepEqual([again.created, again.id], [false, queued.id], 'the same head is the same item');

    const next = teammatePushes('and never to a negative price');
    gitlab.open(7, next);
    const newer = await queueQaForMergeRequest(pool, { projectId: 'demo', iid: 7, goal: 'Round prices, second version' }, new Date(), OWNER, hosts);
    assert.deepEqual([newer.created, newer.commit, newer.superseded], [true, next, [queued.id]], 'a newer head supersedes what was pending of the older one');
    assert.equal((await getWorkItem(pool, queued.id))!.status, 'superseded');
    assert.equal((await getWorkItem(pool, newer.id))!.envelope.goal, 'Round prices, second version');
    assert.equal(headSha(project.repo, 'refs/heads/mr/7'), next);
  });

  test('what cannot be tested is refused before anything is queued', async () => {
    const refusal = (iid: number) => queueQaForMergeRequest(pool, { projectId: 'demo', iid }, new Date(), OWNER, hosts).then(() => null, (error: Error) => error);
    const said = async (iid: number, expected: RegExp) => {
      const error = await refusal(iid);
      assert.ok(error instanceof RequestError, `!${iid}: ${error?.message}`);
      assert.match(error.message, expected);
    };
    await said(99, /has no merge request !99/);
    gitlab.open(8, head, { state: 'merged' });
    await said(8, /Merge request !8 is merged: there is nothing to test before it merges/);
    gitlab.open(9, head, { source_project_id: 44 });
    await said(9, /comes from another project \(a fork\)/);
    gitlab.open(10, head, { target_branch: 'release' });
    await said(10, /targets release; project demo mirrors main/);
    gitlab.open(7, 'e'.repeat(40));
    await said(7, /Merge request !7 is moving: the host names eeeeeeeeeeee as its head and its branch is at/);
    await said(0, /named by its number/);

    await setProfile(null);
    await said(7, /declares no code host/);
    await upsertProject(pool, 'demo', { ...project.profile, codeHost: hostProfile(), upstream: { source: mate, ref: 'refs/remotes/origin/main' } }, new Date());
    await said(7, /does not read its base from the team's server/);
    assert.equal((await pool.query('SELECT count(*)::int AS n FROM work_items')).rows[0].n, 0);
  });

  async function runQa(pieces: QaPieces, goal?: string): Promise<{ item: WorkItem; evidence: string }> {
    const queued = await queueQaForMergeRequest(pool, { projectId: 'demo', iid: 7, ...(goal ? { goal } : {}) }, new Date(), OWNER, hosts);
    const claimed = await claimNext(pool, { workerId: 'test-worker', capabilities: ['docker', 'git'], pools: ['qa'], ttlSeconds: 120, now: new Date() });
    assert.equal(claimed?.item.id, queued.id);
    await handleQa({ ...context(pool, new FakeProvider(), project.dataDir), qa: { deploy: pieces.deploy, suites: { 'node-test': pieces.suite } }, codeHosts: hosts }, claimed!.item, claimed!.lease);
    return { item: (await getWorkItem(pool, queued.id))!, evidence: path.join(project.dataDir, 'evidence', queued.id) };
  }
  const hostEvents = async () => (await pool.query<{ type: string; payload: Record<string, any> }>("SELECT type, payload FROM events WHERE type LIKE 'codehost.%' ORDER BY seq")).rows;

  test('by default nothing is written on the merge request and no artifact is asked for', async () => {
    gitlab.pipelines.push({ id: 51, sha: head, jobs: [{ id: 510, name: 'unit-tests', stage: 'test', status: 'success', artifacts: Buffer.from('zip') }] });
    const { item, evidence } = await runQa(fakeQa());
    assert.equal(item.verdict, 'PASSED');
    assert.deepEqual(gitlab.notes, []);
    assert.ok(!fs.existsSync(path.join(evidence, 'ci')));
    assert.ok(gitlab.requests.every((request) => request.method === 'GET'), 'the host was only read');
    assert.deepEqual(await hostEvents(), []);
  });

  test('the artifacts of the named jobs join the evidence, and what the host did not give is written down', async () => {
    const archive = Buffer.from('PK\u0003\u0004 junit and coverage \u0000ÿ', 'latin1');
    await setProfile({ artifacts: { jobs: ['unit-tests', 'lint', 'e2e'] } });
    gitlab.redirectDownloads = true;
    gitlab.pipelines.push({ id: 51, sha: head, jobs: [{ id: 510, name: 'unit-tests', stage: 'test', status: 'success', artifacts: archive }, { id: 511, name: 'lint', stage: 'test', status: 'success' }] });
    const { item, evidence } = await runQa(fakeQa());

    assert.equal(item.verdict, 'PASSED');
    assert.deepEqual(fs.readFileSync(path.join(evidence, 'ci', 'unit-tests-510.zip')), archive);
    assert.deepEqual((JSON.parse(fs.readFileSync(path.join(evidence, 'ci', 'jobs.json'), 'utf8')) as Array<{ name: string }>).map((job) => job.name), ['unit-tests', 'lint']);
    const notes = fs.readFileSync(path.join(evidence, 'ci', 'notes.txt'), 'utf8');
    assert.match(notes, /The job "lint" \(511, success\) kept no artifacts\./);
    assert.match(notes, /The pipeline 51 has no job named "e2e"\./);
    const manifest = JSON.parse(fs.readFileSync(path.join(evidence, 'manifest.json'), 'utf8')) as { files: Array<{ path: string; kind: string }> };
    assert.deepEqual(manifest.files.filter((file) => file.path.startsWith('ci/')).map((file) => `${file.path} ${file.kind}`), ['ci/jobs.json ci-jobs', 'ci/unit-tests-510.zip ci-artifacts', 'ci/notes.txt ci-notes']);
    assert.deepEqual(verifyEvidence(evidence), [], 'they are part of the package, hash by hash');
    assert.deepEqual(gitlab.notes, [], 'keeping artifacts writes nothing on the merge request');
  });

  test('a host that fails takes nothing away from the run', async () => {
    await setProfile({ artifacts: { jobs: ['unit-tests'] }, feedback: 'comment' });
    const pieces = fakeQa();
    const queued = await queueQaForMergeRequest(pool, { projectId: 'demo', iid: 7 }, new Date(), OWNER, hosts);
    // The merge request was read before the host started failing.
    gitlab.redirect = true;
    const claimed = await claimNext(pool, { workerId: 'test-worker', capabilities: ['docker', 'git'], pools: ['qa'], ttlSeconds: 120, now: new Date() });
    await handleQa({ ...context(pool, new FakeProvider(), project.dataDir), qa: { deploy: pieces.deploy, suites: { 'node-test': pieces.suite } }, codeHosts: hosts }, claimed!.item, claimed!.lease);

    const item = (await getWorkItem(pool, queued.id))!;
    assert.deepEqual([item.status, item.verdict], ['completed', 'PASSED']);
    assert.match(fs.readFileSync(path.join(project.dataDir, 'evidence', queued.id, 'ci', 'notes.txt'), 'utf8'), /The CI of the host could not be read: GitLab refused to read the pipelines/);
    const events = await hostEvents();
    assert.deepEqual(events.map((event) => event.type), ['codehost.feedback_failed']);
    assert.match(events[0]!.payload.reason, /HTTP 302/);
    assert.deepEqual(gitlab.notes, []);
  });

  test('with feedback on, the verdict is one comment that says what was tested and only what the harness computed', async () => {
    await setProfile({ feedback: 'comment' });
    const { item } = await runQa(fakeQa());
    assert.equal(item.verdict, 'PASSED');
    assert.equal(gitlab.notes.length, 1);
    const [note] = gitlab.notes;
    assert.equal(note!.iid, 7);
    assert.match(note!.body, new RegExp(`^\\*\\*QA PASSED\\*\\* on \`${head.slice(0, 12)}\` \\(.*3.*\\)\\.`));
    assert.match(note!.body, /- Environment: qa-demo, deployed version verified at level MACHINE_VERIFIED\n- Suite: node-test at pinned-ref\n- Evidence manifest: [0-9a-f]{12}\n- Work Pool item: WI-/);
    assert.ok(!note!.body.includes('Failed tests') && !note!.body.includes('is now at'));
    const events = await hostEvents();
    assert.deepEqual(events.map((event) => event.type), ['codehost.feedback_published']);
    assert.deepEqual([events[0]!.payload.merge_request, events[0]!.payload.verdict, events[0]!.payload.commit, events[0]!.payload.url], [7, 'PASSED', head, `${gitlab.url}/team/app/-/merge_requests/7#note_4001`]);
  });

  test('a failed run names its failed tests as text, and says when the merge request has moved on', async () => {
    await setProfile({ feedback: 'comment' });
    const queued = await queueQaForMergeRequest(pool, { projectId: 'demo', iid: 7 }, new Date(), OWNER, hosts);
    const item = (await getWorkItem(pool, queued.id))!;
    const facts: VerdictFacts = { verdict: 'FAILED', commit: head, counts: '1 of 3 tests passed', level: 'MACHINE_VERIFIED', manifestSha256: 'f'.repeat(64), failures: ['total with `discount` @all\n/close', ...Array.from({ length: 24 }, (_, index) => `test ${index}`)], environment: 'qa-demo', suiteKind: 'node-test', suiteRef: 'pinned-ref' };
    gitlab.open(7, 'e'.repeat(40));
    await publishVerdict({ ...context(pool, new FakeProvider(), project.dataDir), codeHosts: hosts }, { id: 'demo', profile: project.profile }, item, facts);

    const body = gitlab.notes[0]!.body;
    assert.match(body, /^\*\*QA FAILED\*\* on `[0-9a-f]{12}` \(1 of 3 tests passed\)\./);
    assert.match(body, /Failed tests:\n\n- `total with 'discount' @all \/close`\n- `test 0`/, 'a name is one line inside a code span: it calls no one and runs no command');
    assert.match(body, /- `test 18`\n- and 5 more\n/);
    assert.match(body, new RegExp(`This merge request is now at \`eeeeeeeeeeee\`: the result above is about \`${head.slice(0, 12)}\``));
    assert.ok(body.split('\n').every((line) => !line.startsWith('/')), 'no line can be read as a command of the host');

    await publishVerdict({ ...context(pool, new FakeProvider(), project.dataDir), codeHosts: hosts }, { id: 'demo', profile: { ...project.profile, codeHost: hostProfile() } }, item, facts);
    assert.equal(gitlab.notes.length, 1, 'without feedback in the profile, nothing more is written');
    assert.deepEqual(await ciEvidence({ log: () => undefined, codeHosts: hosts }, { id: 'demo', profile: project.profile }, item, head), [], 'and without named jobs, nothing is asked for');
  });

  test('from the screen, the number of a merge request queues its QA', async () => {
    const server = createApiServer({ db: pool, dataDir: project.dataDir, token: 'api-token-for-tests-0123456789abcdef0123', actor: { kind: 'human', id: 'owner (web)' }, codeHosts: hosts, now: () => new Date() });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    try {
      const port = (server.address() as AddressInfo).port;
      const post = (body: unknown) => fetch(`http://127.0.0.1:${port}/api/v1/work-items`, { method: 'POST', headers: { authorization: 'Bearer api-token-for-tests-0123456789abcdef0123', 'content-type': 'application/json' }, body: JSON.stringify(body) });
      const queued = await post({ type: 'qa', project: 'demo', mr: '!7' });
      assert.equal(queued.status, 200);
      const body = (await queued.json()) as any;
      assert.deepEqual([body.created, body.commit, body.branch, body.mergeRequest], [true, head, 'mr/7', { iid: 7, title: 'Round prices half up', url: `${gitlab.url}/team/app/-/merge_requests/7` }]);
      const detail = (await (await fetch(`http://127.0.0.1:${port}/api/v1/work-items/${body.id}`, { headers: { authorization: 'Bearer api-token-for-tests-0123456789abcdef0123' } })).json()) as any;
      assert.deepEqual(detail.mergeRequest, { iid: 7, title: 'Round prices half up', url: `${gitlab.url}/team/app/-/merge_requests/7`, headSha: head });
      assert.equal((await post({ type: 'qa', project: 'demo', mr: 99 })).status, 400, 'a merge request that is not there is the request\'s mistake');
    } finally {
      server.closeAllConnections();
      await new Promise((resolve) => server.close(resolve));
    }
  });
});

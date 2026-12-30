// A GitLab that keeps what it is sent: enough of its REST API for the adapter, nothing else.
import http from 'node:http';
import type { AddressInfo } from 'node:net';

export const TOKEN = 'fakeGitLabTokenForTests0123456789abcdef';
export const PROJECT = '/api/v4/projects/team%2Fapp';

export interface FakeJob {
  id: number;
  name: string;
  stage: string;
  status: string;
  artifacts?: Buffer;
}

export class FakeGitLab {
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
  ignoreTargetFilter = false;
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
    this.ignoreTargetFilter = false;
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

      if (request.method === 'GET' && rest === '/merge_requests') {
        const state = url.searchParams.get('state');
        // A stand-in that forgets a filter of the address, to see that the adapter checks what it gets.
        const target = this.ignoreTargetFilter ? null : url.searchParams.get('target_branch');
        const all = [...this.mergeRequests.values()].filter((entry) => (!state || entry.state === state) && (!target || entry.target_branch === target));
        const page = Number(url.searchParams.get('page') ?? '1');
        const size = Number(url.searchParams.get('per_page') ?? '20');
        return send(200, all.slice((page - 1) * size, page * size));
      }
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

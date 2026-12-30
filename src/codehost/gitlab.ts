// GitLab through its REST API, version 4 (WP-ADR-052). The token travels only in the PRIVATE-TOKEN
// header of requests to the configured server, never in a URL, a log, an event or an error message.
// A redirect is never followed with it: the one GitLab answers a download with points at a storage
// address that is signed on its own, and is fetched without the token.
import { CodeHostError, type CiJob, type CodeHost, type CodeHostProbe, type CodeHostProfile, type MergeRequest } from './types.ts';

const LOOPBACK = new Set(['127.0.0.1', 'localhost', '[::1]']);
const PAGE = 100;
const MAX_PAGES = 20;

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value);
const safeAddress = (address: string): boolean => {
  try {
    const url = new URL(address);
    return url.protocol === 'https:' || (url.protocol === 'http:' && LOOPBACK.has(url.hostname));
  } catch {
    return false;
  }
};

export class GitLabHost implements CodeHost {
  readonly kind = 'gitlab';
  private readonly base: string;
  private readonly api: string;
  private readonly token: string;
  private readonly timeoutMs: number;

  constructor(profile: CodeHostProfile, token: string, timeoutMs = 30_000) {
    // The token must not cross a network in the clear.
    if (!safeAddress(profile.url)) throw new CodeHostError(`The URL of the code host must be https (plain http only for a loopback address): ${profile.url}`);
    if (!token.trim()) throw new CodeHostError('The token of the code host is empty.');
    this.base = profile.url.replace(/\/+$/, '');
    this.api = `${this.base}/api/v4/projects/${encodeURIComponent(profile.project)}`;
    this.token = token.trim();
    this.timeoutMs = timeoutMs;
  }

  private clean(text: string): string {
    return text.split(this.token).join('<token>');
  }

  private async send(method: 'GET' | 'POST', address: string, body?: unknown, timeoutMs = this.timeoutMs): Promise<Response> {
    try {
      // Never follow a redirect: the token would travel to wherever it points.
      return await fetch(address, {
        method,
        headers: { 'private-token': this.token, accept: 'application/json', ...(body === undefined ? {} : { 'content-type': 'application/json' }) },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        redirect: 'manual',
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch (error) {
      throw new CodeHostError(`GitLab did not answer (${method} ${new URL(address).pathname}): ${this.clean((error as Error).message)}`);
    }
  }

  private async request(method: 'GET' | 'POST', address: string, body?: unknown): Promise<{ status: number; json: unknown }> {
    const response = await this.send(method, address, body);
    const text = await response.text();
    let json: unknown = null;
    try {
      json = text.trim() ? JSON.parse(text) : null;
    } catch {
      json = null;
    }
    return { status: response.status, json };
  }

  private fail(action: string, status: number, json: unknown): never {
    const body = isRecord(json) ? json : {};
    const said = typeof body.message === 'string' ? body.message : isRecord(body.message) ? JSON.stringify(body.message) : typeof body.error === 'string' ? body.error : '';
    const hint = status === 401 ? ' The token was not accepted.'
      : status === 403 ? ' This token may not do that in the project.'
        : status === 404 ? ' The project or what was asked of it does not exist, or this token cannot see it.'
          : status >= 300 && status < 400 ? ' The server redirected the request; check the URL of the code host.'
            : '';
    throw new CodeHostError(this.clean(`GitLab refused to ${action} (HTTP ${status}).${hint}${said ? ` ${said}` : ''}`));
  }

  headRef(iid: number): string {
    return `refs/merge-requests/${iid}/head`;
  }

  /** A merge request as the API gives it; null when it has no head yet, because its diff is still being prepared. */
  private toMergeRequest(json: Record<string, unknown>): MergeRequest | null {
    const refs = isRecord(json.diff_refs) ? json.diff_refs : {};
    const head = typeof refs.head_sha === 'string' && refs.head_sha ? refs.head_sha : json.sha;
    if (typeof head !== 'string' || !head || typeof json.iid !== 'number') return null;
    return {
      iid: json.iid,
      title: String(json.title ?? ''),
      state: String(json.state ?? ''),
      draft: json.draft === true || json.work_in_progress === true,
      sourceBranch: String(json.source_branch ?? ''),
      targetBranch: String(json.target_branch ?? ''),
      headSha: head,
      url: String(json.web_url ?? ''),
      sameProject: json.source_project_id === json.target_project_id,
      labels: Array.isArray(json.labels) ? json.labels.map((label) => (isRecord(label) ? String(label.title ?? label.name ?? '') : String(label))).filter(Boolean) : [],
    };
  }

  async mergeRequest(iid: number): Promise<MergeRequest | null> {
    const { status, json } = await this.request('GET', `${this.api}/merge_requests/${iid}`);
    if (status === 404) return null;
    if (status !== 200 || !isRecord(json)) this.fail(`read the merge request !${iid}`, status, json);
    const found = this.toMergeRequest({ ...json, iid });
    if (!found) throw new CodeHostError(`GitLab has not prepared the merge request !${iid} yet: it reports no head commit. Try again in a moment.`);
    return found;
  }

  async openMergeRequests(targetBranch: string): Promise<MergeRequest[]> {
    const open: MergeRequest[] = [];
    for (let page = 1; page <= MAX_PAGES; page++) {
      const { status, json } = await this.request('GET', `${this.api}/merge_requests?state=opened&target_branch=${encodeURIComponent(targetBranch)}&order_by=updated_at&sort=desc&per_page=${PAGE}&page=${page}`);
      if (status !== 200 || !Array.isArray(json)) this.fail('list the open merge requests', status, json);
      for (const entry of json) {
        const found = isRecord(entry) ? this.toMergeRequest(entry) : null;
        // The filter of the address is the server's; what it returns is checked again here.
        if (found && found.state === 'opened' && found.targetBranch === targetBranch) open.push(found);
      }
      if (json.length < PAGE) break;
    }
    return open;
  }

  async changedFiles(iid: number): Promise<string[]> {
    const files = new Set<string>();
    for (let page = 1; page <= MAX_PAGES; page++) {
      const { status, json } = await this.request('GET', `${this.api}/merge_requests/${iid}/diffs?per_page=${PAGE}&page=${page}`);
      if (status !== 200 || !Array.isArray(json)) this.fail(`read the files of the merge request !${iid}`, status, json);
      for (const entry of json) if (isRecord(entry) && typeof entry.new_path === 'string') files.add(entry.new_path);
      if (json.length < PAGE) break;
    }
    return [...files];
  }

  async jobs(sha: string): Promise<CiJob[]> {
    const pipelines = await this.request('GET', `${this.api}/pipelines?sha=${encodeURIComponent(sha)}&order_by=id&sort=desc&per_page=1`);
    if (pipelines.status !== 200 || !Array.isArray(pipelines.json)) this.fail(`read the pipelines of ${sha.slice(0, 12)}`, pipelines.status, pipelines.json);
    const newest = pipelines.json[0];
    if (!isRecord(newest) || typeof newest.id !== 'number') return [];
    const jobs: CiJob[] = [];
    for (let page = 1; page <= MAX_PAGES; page++) {
      const { status, json } = await this.request('GET', `${this.api}/pipelines/${newest.id}/jobs?per_page=${PAGE}&page=${page}`);
      if (status !== 200 || !Array.isArray(json)) this.fail(`read the jobs of the pipeline ${newest.id}`, status, json);
      for (const job of json) {
        if (!isRecord(job) || typeof job.id !== 'number') continue;
        const archive = isRecord(job.artifacts_file) && typeof job.artifacts_file.size === 'number' ? job.artifacts_file.size : null;
        jobs.push({ id: job.id, name: String(job.name ?? ''), stage: String(job.stage ?? ''), status: String(job.status ?? ''), pipelineId: newest.id, artifactsBytes: archive, url: String(job.web_url ?? '') });
      }
      if (json.length < PAGE) break;
    }
    return jobs;
  }

  async artifacts(jobId: number, maxBytes: number): Promise<Buffer | null> {
    let response = await this.send('GET', `${this.api}/jobs/${jobId}/artifacts`, undefined, 120_000);
    if (response.status === 404) return null;
    if (response.status >= 300 && response.status < 400) {
      const location = response.headers.get('location') ?? '';
      await response.body?.cancel().catch(() => undefined);
      if (!safeAddress(location)) throw new CodeHostError(`GitLab sent the artifacts of the job ${jobId} to an address the harness does not read.`);
      try {
        // The storage address is signed on its own: the token stays behind.
        response = await fetch(location, { redirect: 'follow', signal: AbortSignal.timeout(120_000) });
      } catch (error) {
        throw new CodeHostError(`The artifacts of the job ${jobId} could not be downloaded: ${this.clean((error as Error).message)}`);
      }
    }
    if (response.status !== 200) {
      await response.body?.cancel().catch(() => undefined);
      this.fail(`download the artifacts of the job ${jobId}`, response.status, null);
    }
    const declared = Number(response.headers.get('content-length') ?? '0');
    if (declared > maxBytes) {
      await response.body?.cancel().catch(() => undefined);
      throw new CodeHostError(`The artifacts of the job ${jobId} take ${declared} bytes; the limit is ${maxBytes}.`);
    }
    const chunks: Uint8Array[] = [];
    let size = 0;
    const reader = response.body?.getReader();
    while (reader) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.length;
      if (size > maxBytes) {
        await reader.cancel().catch(() => undefined);
        throw new CodeHostError(`The artifacts of the job ${jobId} take more than ${maxBytes} bytes, the limit.`);
      }
      chunks.push(value);
    }
    return Buffer.concat(chunks);
  }

  async comment(mergeRequest: Pick<MergeRequest, 'iid' | 'url'>, text: string): Promise<{ url: string }> {
    const { status, json } = await this.request('POST', `${this.api}/merge_requests/${mergeRequest.iid}/notes`, { body: text });
    if (status !== 201 || !isRecord(json) || (typeof json.id !== 'number' && typeof json.id !== 'string')) this.fail(`comment on the merge request !${mergeRequest.iid}`, status, json);
    return { url: `${mergeRequest.url}#note_${json.id}` };
  }

  async probe(): Promise<CodeHostProbe> {
    const me = await this.request('GET', `${this.base}/api/v4/user`);
    if (me.status !== 200 || !isRecord(me.json) || typeof me.json.username !== 'string') this.fail('identify the account of the token', me.status, me.json);
    const project = await this.request('GET', this.api);
    if (project.status !== 200 || !isRecord(project.json) || (typeof project.json.id !== 'number' && typeof project.json.id !== 'string')) this.fail('read the project', project.status, project.json);
    return { user: me.json.username, project: { id: String(project.json.id), name: String(project.json.path_with_namespace ?? project.json.name ?? ''), url: String(project.json.web_url ?? '') } };
  }
}

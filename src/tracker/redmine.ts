// Redmine through its REST API (WP-ADR-031). The API key travels only in the X-Redmine-API-Key
// header of requests to the configured server, never in a URL, a log, an event or an error message.
import type { DraftPriority, TicketAttachment, TicketDraft, TrackerAdapter, TrackerIssue, TrackerProbe, TrackerProfile } from './types.ts';
import { TrackerError } from './types.ts';

/** Priority ids of a stock Redmine; a profile overrides them when its server differs. */
const STOCK_PRIORITIES: Record<DraftPriority, number> = { low: 1, normal: 2, high: 3, urgent: 4, immediate: 5 };
const LOOPBACK = new Set(['127.0.0.1', 'localhost', '[::1]']);
const SEARCH_LIMIT = 100;

interface RedmineIssue {
  id: number;
  subject: string;
  status?: { name?: string; is_closed?: boolean };
  closed_on?: string | null;
}

export class RedmineAdapter implements TrackerAdapter {
  readonly kind = 'redmine';
  private readonly base: string;
  private readonly profile: TrackerProfile;
  private readonly apiKey: string;
  private readonly timeoutMs: number;
  private projectId: number | null = null;

  constructor(profile: TrackerProfile, apiKey: string, timeoutMs = 30_000) {
    let url: URL;
    try {
      url = new URL(profile.url);
    } catch {
      throw new TrackerError(`The tracker URL is not a URL: ${profile.url}`);
    }
    // The key must not cross a network in the clear.
    if (url.protocol !== 'https:' && !(url.protocol === 'http:' && LOOPBACK.has(url.hostname))) {
      throw new TrackerError(`The tracker URL must be https (plain http only for a loopback address): ${profile.url}`);
    }
    if (!apiKey.trim()) throw new TrackerError('The Redmine API key is empty.');
    this.base = profile.url.replace(/\/+$/, '');
    this.profile = profile;
    this.apiKey = apiKey.trim();
    this.timeoutMs = timeoutMs;
  }

  private clean(text: string): string {
    return text.split(this.apiKey).join('<REDMINE_API_KEY>');
  }

  private async request(method: 'GET' | 'POST', route: string, body?: { json: unknown } | { bytes: Buffer }): Promise<{ status: number; json: Record<string, unknown> | null }> {
    const headers: Record<string, string> = { 'X-Redmine-API-Key': this.apiKey, accept: 'application/json' };
    let payload: string | Uint8Array | undefined;
    if (body && 'json' in body) {
      headers['content-type'] = 'application/json';
      payload = JSON.stringify(body.json);
    } else if (body) {
      headers['content-type'] = 'application/octet-stream';
      payload = new Uint8Array(body.bytes);
    }
    let response: Response;
    try {
      // Never follow a redirect: the key would travel to wherever it points.
      response = await fetch(`${this.base}${route}`, { method, headers, ...(payload === undefined ? {} : { body: payload }), redirect: 'manual', signal: AbortSignal.timeout(this.timeoutMs) });
    } catch (error) {
      throw new TrackerError(`Redmine did not answer (${method} ${route.split('?')[0]}): ${this.clean((error as Error).message)}`);
    }
    const text = await response.text();
    let json: Record<string, unknown> | null = null;
    try {
      json = text.trim() ? (JSON.parse(text) as Record<string, unknown>) : null;
    } catch {
      json = null;
    }
    return { status: response.status, json };
  }

  private fail(action: string, status: number, json: Record<string, unknown> | null): never {
    const errors = Array.isArray(json?.errors) ? ` ${(json.errors as unknown[]).map(String).join('; ')}` : '';
    const hint = status === 401 ? ' The API key was not accepted.'
      : status === 403 ? ' This account may not do that in the project.'
        : status === 404 ? ' The project or the issue does not exist, or this account cannot see it.'
          : status >= 300 && status < 400 ? ' The server redirected the request; check the URL of the tracker.'
            : '';
    throw new TrackerError(this.clean(`Redmine refused to ${action} (HTTP ${status}).${hint}${errors}`));
  }

  private toIssue(issue: RedmineIssue): TrackerIssue {
    return {
      id: String(issue.id),
      url: `${this.base}/issues/${issue.id}`,
      subject: issue.subject,
      status: issue.status?.name ?? 'unknown',
      closed: issue.status?.is_closed ?? (issue.closed_on !== undefined && issue.closed_on !== null),
    };
  }

  /** Creating an issue wants the numeric id; the profile may hold the identifier. */
  private async numericProjectId(): Promise<number> {
    if (this.projectId !== null) return this.projectId;
    const { status, json } = await this.request('GET', `/projects/${encodeURIComponent(this.profile.project)}.json`);
    const id = (json?.project as { id?: unknown } | undefined)?.id;
    if (status !== 200 || typeof id !== 'number') this.fail(`read the project ${this.profile.project}`, status, json);
    this.projectId = id;
    return id;
  }

  async search(text: string): Promise<TrackerIssue[]> {
    const query = new URLSearchParams({ status_id: '*', subject: `~${text}`, limit: String(SEARCH_LIMIT) });
    const { status, json } = await this.request('GET', `/projects/${encodeURIComponent(this.profile.project)}/issues.json?${query.toString()}`);
    if (status !== 200 || !Array.isArray(json?.issues)) this.fail('search its issues', status, json);
    return (json.issues as RedmineIssue[]).map((issue) => this.toIssue(issue));
  }

  async create(draft: TicketDraft, attachments: TicketAttachment[]): Promise<TrackerIssue> {
    const projectId = await this.numericProjectId();
    const uploads: Array<{ token: string; filename: string }> = [];
    for (const attachment of attachments) {
      const { status, json } = await this.request('POST', `/uploads.json?${new URLSearchParams({ filename: attachment.filename }).toString()}`, { bytes: attachment.content });
      const token = (json?.upload as { token?: unknown } | undefined)?.token;
      if (status !== 201 || typeof token !== 'string') this.fail(`upload ${attachment.filename}`, status, json);
      uploads.push({ token, filename: attachment.filename });
    }
    const priorityId = this.profile.priorities?.[draft.priority] ?? STOCK_PRIORITIES[draft.priority];
    const { status, json } = await this.request('POST', '/issues.json', {
      json: { issue: { project_id: projectId, tracker_id: this.profile.issueType, subject: draft.subject, description: draft.description, priority_id: priorityId, ...(uploads.length > 0 ? { uploads } : {}) } },
    });
    const issue = json?.issue as RedmineIssue | undefined;
    if (status !== 201 || typeof issue?.id !== 'number') this.fail('create the issue', status, json);
    return this.toIssue(issue);
  }

  async status(id: string): Promise<TrackerIssue | null> {
    if (!/^\d+$/.test(id)) throw new TrackerError(`A Redmine issue id is a number: ${id}`);
    const { status, json } = await this.request('GET', `/issues/${id}.json`);
    if (status === 404) return null;
    const issue = json?.issue as RedmineIssue | undefined;
    if (status !== 200 || typeof issue?.id !== 'number') this.fail(`read the issue ${id}`, status, json);
    return this.toIssue(issue);
  }

  async probe(): Promise<TrackerProbe> {
    const me = await this.request('GET', '/users/current.json');
    const login = (me.json?.user as { login?: unknown } | undefined)?.login;
    if (me.status !== 200 || typeof login !== 'string') this.fail('identify the account of the API key', me.status, me.json);
    const found = await this.request('GET', `/projects/${encodeURIComponent(this.profile.project)}.json?include=trackers`);
    const project = found.json?.project as { id?: unknown; name?: unknown; trackers?: Array<{ id: number; name: string }> } | undefined;
    if (found.status !== 200 || typeof project?.id !== 'number') this.fail(`read the project ${this.profile.project}`, found.status, found.json);
    this.projectId = project.id;
    const issueType = (project.trackers ?? []).find((tracker) => tracker.id === this.profile.issueType)?.name ?? null;
    return { user: login, project: { id: String(project.id), name: String(project.name ?? '') }, issueType };
  }
}

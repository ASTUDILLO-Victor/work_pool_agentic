// Jira through its REST API (WP-ADR-051): Cloud and Data Center. The token travels only in the
// Authorization header of requests to the configured server, never in a URL, a log, an event or an
// error message. A description is sent as text, in the wiki markup both products read, so the
// project's template is the same file whatever the tracker.
import type { DraftPriority, TicketAttachment, TicketDraft, TrackerAdapter, TrackerIssue, TrackerProbe, TrackerProfile } from './types.ts';
import { JIRA_PROJECT_KEY, TrackerError } from './types.ts';

/** Priority ids of a stock Jira (1 Highest ... 5 Lowest); a profile overrides them when its site differs. */
const STOCK_PRIORITIES: Record<DraftPriority, number> = { low: 4, normal: 3, high: 2, urgent: 1, immediate: 1 };
const LOOPBACK = new Set(['127.0.0.1', 'localhost', '[::1]']);
const SEARCH_LIMIT = 100;
const SEARCH_WORDS = 12;
const ISSUE_KEY = /^[A-Z][A-Z0-9_]+-\d+$/;
const ISSUE_FIELDS = ['summary', 'status', 'resolution'];

interface JiraIssue {
  key?: string;
  fields?: { summary?: string; status?: { name?: string; statusCategory?: { key?: string } }; resolution?: unknown };
}

type Body = { json: unknown } | { file: TicketAttachment };

export class JiraAdapter implements TrackerAdapter {
  readonly kind = 'jira';
  private readonly base: string;
  private readonly profile: TrackerProfile;
  private readonly token: string;
  private readonly authorization: string;
  private readonly cloud: boolean;
  private readonly timeoutMs: number;

  constructor(profile: TrackerProfile, token: string, timeoutMs = 30_000) {
    let url: URL;
    try {
      url = new URL(profile.url);
    } catch {
      throw new TrackerError(`The tracker URL is not a URL: ${profile.url}`);
    }
    // The token must not cross a network in the clear.
    if (url.protocol !== 'https:' && !(url.protocol === 'http:' && LOOPBACK.has(url.hostname))) {
      throw new TrackerError(`The tracker URL must be https (plain http only for a loopback address): ${profile.url}`);
    }
    if (!token.trim()) throw new TrackerError('The Jira token is empty.');
    if (!JIRA_PROJECT_KEY.test(profile.project)) throw new TrackerError(`A Jira project is named by its key, in capital letters: ${profile.project}`);
    this.base = profile.url.replace(/\/+$/, '');
    this.profile = profile;
    this.token = token.trim();
    // Cloud signs with the account and its API token; Data Center takes a personal access token on its own.
    this.authorization = profile.user?.trim() ? `Basic ${Buffer.from(`${profile.user.trim()}:${this.token}`).toString('base64')}` : `Bearer ${this.token}`;
    this.cloud = (profile.deployment ?? (url.hostname.toLowerCase().endsWith('.atlassian.net') ? 'cloud' : 'datacenter')) === 'cloud';
    this.timeoutMs = timeoutMs;
  }

  private clean(text: string): string {
    return text.split(this.token).join('<JIRA_API_TOKEN>').split(this.authorization).join('<JIRA_API_TOKEN>');
  }

  private async request(method: 'GET' | 'POST', route: string, body?: Body): Promise<{ status: number; json: unknown }> {
    const headers: Record<string, string> = { authorization: this.authorization, accept: 'application/json' };
    let payload: string | FormData | undefined;
    if (body && 'json' in body) {
      headers['content-type'] = 'application/json';
      payload = JSON.stringify(body.json);
    } else if (body) {
      // Jira refuses an upload without this header; the content type, with its boundary, is set by the form itself.
      headers['x-atlassian-token'] = 'no-check';
      payload = new FormData();
      payload.append('file', new Blob([new Uint8Array(body.file.content)]), body.file.filename);
    }
    let response: Response;
    try {
      // Never follow a redirect: the token would travel to wherever it points.
      response = await fetch(`${this.base}${route}`, { method, headers, ...(payload === undefined ? {} : { body: payload }), redirect: 'manual', signal: AbortSignal.timeout(this.timeoutMs) });
    } catch (error) {
      throw new TrackerError(`Jira did not answer (${method} ${route.split('?')[0]}): ${this.clean((error as Error).message)}`);
    }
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
    const body = (json ?? {}) as { errorMessages?: unknown; errors?: unknown };
    const said = [
      ...(Array.isArray(body.errorMessages) ? body.errorMessages.map(String) : []),
      ...(typeof body.errors === 'object' && body.errors !== null ? Object.entries(body.errors).map(([field, message]) => `${field}: ${String(message)}`) : []),
    ];
    const hint = status === 401 ? ` The credential was not accepted${this.profile.user ? '' : '; Jira Cloud signs with the account too: set "user" in the tracker of the profile'}.`
      : status === 403 ? ' This account may not do that in the project.'
        : status === 404 ? ' The project or the issue does not exist, or this account cannot see it.'
          : status >= 300 && status < 400 ? ' The server redirected the request; check the URL of the tracker.'
            : '';
    throw new TrackerError(this.clean(`Jira refused to ${action} (HTTP ${status}).${hint}${said.length ? ` ${said.join('; ')}` : ''}`));
  }

  private toIssue(issue: JiraIssue): TrackerIssue {
    const status = issue.fields?.status;
    return {
      id: issue.key!,
      url: `${this.base}/browse/${issue.key!}`,
      subject: issue.fields?.summary ?? '',
      status: status?.name ?? 'unknown',
      // Done is a category of statuses; a resolution marks a classic workflow's closed issue.
      closed: status?.statusCategory?.key === 'done' || (issue.fields?.resolution !== undefined && issue.fields.resolution !== null),
    };
  }

  /**
   * Issues of the project whose summary holds the words of the text. Jira searches a summary by its
   * words, not as a piece of text, so only words are sent, in lower case: nothing in them can be read
   * as an operator. Whoever asks compares the summaries exactly.
   */
  async search(text: string): Promise<TrackerIssue[]> {
    const words = [...new Set(text.toLowerCase().split(/[^\p{L}\p{N}]+/u).filter((word) => word.length > 1))].slice(0, SEARCH_WORDS);
    const jql = `project = "${this.profile.project}"${words.length > 0 ? ` AND summary ~ "${words.join(' ')}"` : ''} ORDER BY created DESC`;
    const { status, json } = await this.request('POST', this.cloud ? '/rest/api/3/search/jql' : '/rest/api/2/search', { json: { jql, fields: ISSUE_FIELDS, maxResults: SEARCH_LIMIT } });
    const issues = (json as { issues?: unknown } | null)?.issues;
    if (status !== 200 || !Array.isArray(issues)) this.fail('search its issues', status, json);
    return (issues as JiraIssue[]).filter((issue) => typeof issue.key === 'string').map((issue) => this.toIssue(issue));
  }

  /** Creates the issue, then attaches its files: Jira takes attachments only on an issue that exists. */
  async create(draft: TicketDraft, attachments: TicketAttachment[]): Promise<TrackerIssue> {
    const priorityId = this.profile.priorities?.[draft.priority] ?? STOCK_PRIORITIES[draft.priority];
    const created = await this.request('POST', '/rest/api/2/issue', {
      json: { fields: { project: { key: this.profile.project }, issuetype: { id: String(this.profile.issueType) }, summary: draft.subject, description: draft.description, priority: { id: String(priorityId) } } },
    });
    const key = (created.json as { key?: unknown } | null)?.key;
    if (created.status !== 201 || typeof key !== 'string') this.fail('create the issue', created.status, created.json);
    for (const attachment of attachments) {
      const { status, json } = await this.request('POST', `/rest/api/2/issue/${encodeURIComponent(key)}/attachments`, { file: attachment });
      if (status !== 200) {
        try {
          this.fail(`attach ${attachment.filename}`, status, json);
        } catch (error) {
          throw new TrackerError(`Jira created ${key} (${this.base}/browse/${key}) and then stopped: ${(error as Error).message} Attach what is missing by hand; approving again links that issue instead of creating another.`);
        }
      }
    }
    // What the server says of the issue it just created; if it cannot be read back, the issue still exists.
    return (await this.status(key).catch(() => null)) ?? { id: key, url: `${this.base}/browse/${key}`, subject: draft.subject, status: 'unknown', closed: false };
  }

  async status(id: string): Promise<TrackerIssue | null> {
    if (!ISSUE_KEY.test(id)) throw new TrackerError(`A Jira issue is named by its key, such as ${this.profile.project}-123: ${id}`);
    const { status, json } = await this.request('GET', `/rest/api/2/issue/${encodeURIComponent(id)}?fields=${ISSUE_FIELDS.join(',')}`);
    if (status === 404) return null;
    const issue = json as JiraIssue | null;
    if (status !== 200 || typeof issue?.key !== 'string') this.fail(`read the issue ${id}`, status, json);
    return this.toIssue(issue);
  }

  async probe(): Promise<TrackerProbe> {
    const me = await this.request('GET', '/rest/api/2/myself');
    const account = me.json as { displayName?: unknown; name?: unknown; emailAddress?: unknown } | null;
    const user = [account?.displayName, account?.name, account?.emailAddress].find((value): value is string => typeof value === 'string' && value !== '');
    if (me.status !== 200 || !user) this.fail('identify the account of the token', me.status, me.json);
    const found = await this.request('GET', `/rest/api/2/project/${encodeURIComponent(this.profile.project)}`);
    const project = found.json as { id?: unknown; name?: unknown; issueTypes?: Array<{ id?: unknown; name?: unknown }> } | null;
    if (found.status !== 200 || (typeof project?.id !== 'string' && typeof project?.id !== 'number')) this.fail(`read the project ${this.profile.project}`, found.status, found.json);
    const issueType = (project.issueTypes ?? []).find((type) => String(type.id) === String(this.profile.issueType))?.name;
    return { user, project: { id: String(project.id), name: String(project.name ?? '') }, issueType: typeof issueType === 'string' ? issueType : null };
  }
}

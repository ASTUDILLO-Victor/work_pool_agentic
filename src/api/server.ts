// The harness's own HTTP API (WP-ADR-047; QA.txt v1.1 section 6): what the command line shows, as
// JSON, for the web screen and for whatever else a person runs on this machine. This first part only
// reads. It never trusts where a request comes from:
//   - it listens on the loopback interface only;
//   - every call needs the token of this installation, in the Authorization header;
//   - a Host that is not this machine is refused (a page elsewhere cannot rebind a name to it);
//   - a request sent by another site (Origin) is refused, and no CORS header is ever sent.
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { inbox } from '../approvals.ts';
import type { Pool } from '../db/pool.ts';
import { deliveryOf, deploymentAskOf, specTaskOf, suiteOverrideOf, ticketOf, type Subject } from '../handlers/followups.ts';
import { toLease, type Lease } from '../leases.ts';
import { getProject } from '../projects.ts';
import { openDeployments } from '../qa/deploy-manual.ts';
import { getWorkItem, listItems, type WorkItem } from '../queue.ts';
import { resourceOverview } from '../recovery.ts';
import { listWorkers, uncoveredRequirements, workerState } from '../workers.ts';

export interface ApiContext {
  db: Pool;
  dataDir: string;
  /** The secret a caller proves it holds. Never logged, never part of a URL. */
  token: string;
  now: () => Date;
}

export const API_PREFIX = '/api/v1';
/** Below the Windows dynamic range, like the QA ports (WP-ADR-039). */
export const DEFAULT_API_PORT = 45800;
const MAX_PAGE = 200;

class HttpError extends Error {
  readonly status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

const notFound = (what: string): never => {
  throw new HttpError(404, `${what} does not exist.`);
};

const sameToken = (given: string, expected: string): boolean => {
  const a = crypto.createHash('sha256').update(given).digest();
  const b = crypto.createHash('sha256').update(expected).digest();
  return crypto.timingSafeEqual(a, b);
};

/** The hosts a browser on this machine reaches the server by, for the port it listens on. */
const localHosts = (port: number): Set<string> => new Set([`127.0.0.1:${port}`, `localhost:${port}`, `[::1]:${port}`]);

/** Why a request is refused before anything is read; null when it may go on. */
export function refusal(request: { method?: string | undefined; headers: http.IncomingHttpHeaders }, port: number, token: string): { status: number; error: string; allow?: string } | null {
  const hosts = localHosts(port);
  if (!hosts.has(String(request.headers.host ?? '').toLowerCase())) return { status: 403, error: 'This server only answers to this machine by its own address.' };
  const origin = request.headers.origin;
  if (origin !== undefined && !hosts.has(String(origin).toLowerCase().replace(/^http:\/\//, ''))) return { status: 403, error: 'Requests from another site are refused.' };
  if (request.method !== 'GET') return { status: 405, error: 'Only GET is supported.', allow: 'GET' };
  const authorization = String(request.headers.authorization ?? '');
  const given = /^Bearer (.+)$/.exec(authorization)?.[1];
  if (!given || !sameToken(given, token)) return { status: 401, error: 'A valid token is required: Authorization: Bearer <token>.' };
  return null;
}

const approvalKind = (item: WorkItem): string => {
  if (item.type !== 'approval') return item.type;
  if (ticketOf(item)) return 'ticket';
  if (item.envelope.approves === 'spec') return 'spec';
  if (item.envelope.approves === 'suite') return 'suite';
  if (deliveryOf(item)) return 'delivery';
  return 'change';
};

function itemSummary(item: WorkItem) {
  return {
    id: item.id,
    type: item.type,
    kind: approvalKind(item),
    pool: item.pool,
    status: item.status,
    verdict: item.verdict,
    projectId: item.projectId,
    parentId: item.parentId,
    branch: item.branch,
    risk: item.risk,
    attempts: item.attempts,
    goal: item.envelope.goal,
    retryAt: item.retryAt ?? null,
    createdAt: item.createdAt,
    updatedAt: item.updatedAt,
  };
}

/** What a person needs to decide on an item, without the whole envelope. */
function itemDetail(item: WorkItem) {
  const subject = (item.envelope.subject ?? null) as Subject | null;
  const ticket = ticketOf(item);
  const delivery = deliveryOf(item);
  const suite = suiteOverrideOf(item);
  const task = specTaskOf(item);
  const ask = deploymentAskOf(item);
  return {
    ...itemSummary(item),
    note: typeof item.envelope.note === 'string' ? item.envelope.note : null,
    requires: item.requires,
    resourceId: item.resourceId,
    subject: subject && { repo: subject.repo, branch: subject.branch, base: subject.base, commit: subject.commit },
    ticket: ticket && { id: ticket.id, subject: ticket.subject, priority: ticket.priority, draft: path.join(ticket.dir, 'draft.md'), draftSha256: ticket.draft_sha256, attachments: ticket.attachments, tracker: ticket.tracker, tests: ticket.tests },
    delivery: delivery && { branch: delivery.branch, target: delivery.target, base: delivery.base, pushUrl: delivery.push_url, approvalId: delivery.approval_id, commits: delivery.replayed.length },
    suiteChange: suite && { ref: suite.ref, fromRef: suite.from_ref, repo: suite.subject.repo, branch: suite.subject.branch },
    spec: task && { change: task.change, index: task.index + 1, total: task.total },
    deployment: ask && { purpose: ask.purpose, commit: ask.commit, resourceId: ask.resource_id, url: ask.url, qaItem: ask.qa_item, expiresAt: ask.expires_at },
  };
}

const leaseView = (lease: Lease | null) =>
  lease && { leaseId: lease.leaseId, kind: lease.kind, targetId: lease.targetId, status: lease.status, holder: lease.holder, ownerItemId: lease.ownerItemId, acquiredAt: lease.acquiredAt, expiresAt: lease.expiresAt, maxUntil: lease.maxUntil, overdue: lease.overdue, endedAt: lease.endedAt, endReason: lease.endReason };

const pageSize = (url: URL, fallback: number): number => {
  const asked = Number(url.searchParams.get('limit') ?? fallback);
  return Number.isInteger(asked) && asked > 0 ? Math.min(asked, MAX_PAGE) : fallback;
};

async function summary(ctx: ApiContext) {
  const now = ctx.now();
  const byStatus = await ctx.db.query<{ status: string; n: number }>('SELECT status, count(*)::int AS n FROM work_items GROUP BY status');
  const workers = await listWorkers(ctx.db);
  const environments = await ctx.db.query<{ id: string; status: string; project_id: string }>('SELECT id, status, project_id FROM resources ORDER BY id');
  const events = await ctx.db.query<{ seq: number }>('SELECT coalesce(max(seq), 0)::int AS seq FROM events');
  const uncovered = await uncoveredRequirements(ctx.db, now);
  return {
    now,
    items: Object.fromEntries(byStatus.rows.map((row) => [row.status, row.n])),
    inbox: { approvals: (await inbox(ctx.db)).length, deployments: (await openDeployments(ctx.db)).length },
    workers: { alive: workers.filter((worker) => workerState(worker, now) === 'alive').length, total: workers.length },
    environments: environments.rows.map((row) => ({ id: row.id, projectId: row.project_id, status: row.status })),
    uncovered: uncovered.map((entry) => ({ requires: entry.requires, lacking: entry.lacking, items: entry.items.length })),
    lastEvent: events.rows[0]?.seq ?? 0,
  };
}

async function projects(ctx: ApiContext, id?: string) {
  const { rows } = await ctx.db.query<{ id: string; updated_at: Date }>('SELECT id, updated_at FROM projects WHERE ($1::text IS NULL OR id = $1) ORDER BY id', [id ?? null]);
  const list = [];
  for (const row of rows) {
    const { profile } = (await getProject(ctx.db, row.id))!;
    list.push({
      id: row.id,
      repo: profile.repo,
      defaultBranch: profile.defaultBranch,
      mirrors: profile.upstream ? { source: profile.upstream.source, ref: profile.upstream.ref } : null,
      risk: profile.dev.risk,
      checks: profile.dev.checks.map((check) => [check.command, ...check.args].join(' ')),
      qa: profile.qa ? { suite: { kind: profile.qa.suite.kind, repo: profile.qa.suite.repo, ref: profile.qa.suite.ref }, environment: profile.qa.environment.resourceId, deployedBy: profile.qa.environment.manual ? 'person' : 'harness' } : null,
      tracker: profile.tracker ? { kind: profile.tracker.kind, url: profile.tracker.url, project: profile.tracker.project } : null,
      updatedAt: row.updated_at,
    });
  }
  return list;
}

async function environments(ctx: ApiContext, id?: string) {
  const overview = await resourceOverview(ctx.db, id);
  return overview.map((entry) => ({ ...entry.resource, lease: leaseView(entry.lease), note: entry.note, noteAt: entry.noteAt }));
}

async function environmentDetail(ctx: ApiContext, id: string) {
  const [environment] = await environments(ctx, id);
  if (!environment) notFound(`Environment ${id}`);
  const deployments = await ctx.db.query(
    `SELECT work_item_id AS "workItemId", purpose, adapter, commit_sha AS commit, verification_level AS level, ok, started_at AS "startedAt", finished_at AS "finishedAt"
     FROM qa_deployments WHERE resource_id = $1 ORDER BY id DESC LIMIT 30`,
    [id],
  );
  const leases = await ctx.db.query("SELECT * FROM leases WHERE kind = 'resource' AND target_id = $1 ORDER BY lease_id DESC LIMIT 15", [id]);
  return { ...environment, deployments: deployments.rows, leases: leases.rows.map((row) => leaseView(toLease(row))) };
}

async function workItems(ctx: ApiContext, url: URL) {
  const filters: string[] = [];
  const values: unknown[] = [];
  for (const [param, column] of [['project', 'project_id'], ['status', 'status'], ['type', 'type'], ['pool', 'pool']] as const) {
    const value = url.searchParams.get(param);
    if (value === null) continue;
    values.push(value.split(','));
    filters.push(`${column} = ANY($${values.length})`);
  }
  values.push(pageSize(url, 50));
  const { rows } = await ctx.db.query<{ id: string }>(`SELECT id FROM work_items ${filters.length > 0 ? `WHERE ${filters.join(' AND ')}` : ''} ORDER BY created_at DESC, id DESC LIMIT $${values.length}`, values);
  const items = [];
  for (const row of rows) items.push(itemSummary((await getWorkItem(ctx.db, row.id))!));
  return items;
}

async function workItemDetail(ctx: ApiContext, id: string) {
  const item = await getWorkItem(ctx.db, id);
  if (!item) return notFound(`Work item ${id}`);
  let root = item;
  while (root.parentId) root = (await getWorkItem(ctx.db, root.parentId))!;
  const chain = (await listItems(ctx.db, { rootId: root.id })).map(itemSummary);
  const completion = await ctx.db.query<{ payload: Record<string, unknown>; occurred_at: Date }>("SELECT payload, occurred_at FROM events WHERE work_item_id = $1 AND type = 'work_item.completed' ORDER BY seq DESC LIMIT 1", [id]);
  const runs = await ctx.db.query(
    `SELECT run_id AS "runId", status, effort, cost_usd AS "costUsd", duration_ms AS "durationMs", num_turns AS "numTurns", started_at AS "startedAt", notes->>'role' AS role
     FROM runs WHERE work_item_id = $1 ORDER BY started_at`,
    [id],
  );
  const evidence = await ctx.db.query('SELECT kind, path, sha256, size_bytes AS "sizeBytes" FROM artifacts WHERE work_item_id = $1 ORDER BY id', [id]);
  const done = completion.rows[0];
  return {
    ...itemDetail(item),
    completion: done ? { at: done.occurred_at, reasons: Array.isArray(done.payload.reasons) ? done.payload.reasons : [], tests: done.payload.tests ?? null, level: done.payload.level ?? null, issue: done.payload.issue ?? null, issueUrl: done.payload.issue_url ?? null } : null,
    chain,
    runs: runs.rows,
    evidence: evidence.rows,
  };
}

async function inboxView(ctx: ApiContext) {
  const deployments = await openDeployments(ctx.db);
  return {
    approvals: (await inbox(ctx.db)).map(itemDetail),
    deployments: deployments.map(({ item, ask, claimedBy, until, overdue }) => ({ ...itemSummary(item), purpose: ask.purpose, commit: ask.commit, resourceId: ask.resource_id, url: ask.url, qaItem: ask.qa_item, steps: path.join(ask.package_dir, 'deployment-steps.md'), expiresAt: ask.expires_at, claimedBy, until, overdue })),
  };
}

async function workers(ctx: ApiContext) {
  const now = ctx.now();
  return {
    workers: (await listWorkers(ctx.db)).map((worker) => ({ ...worker, state: workerState(worker, now) })),
    uncovered: await uncoveredRequirements(ctx.db, now),
  };
}

async function events(ctx: ApiContext, url: URL) {
  const after = Number(url.searchParams.get('after') ?? 0);
  const limit = pageSize(url, 100);
  // Without a starting point, the latest ones; with one, what came after it, in order.
  const { rows } = Number.isInteger(after) && after > 0
    ? await ctx.db.query('SELECT seq, type, occurred_at, project_id, work_item_id, resource_id, actor_kind, actor_id, payload FROM events WHERE seq > $1 ORDER BY seq LIMIT $2', [after, limit])
    : await ctx.db.query('SELECT * FROM (SELECT seq, type, occurred_at, project_id, work_item_id, resource_id, actor_kind, actor_id, payload FROM events ORDER BY seq DESC LIMIT $1) latest ORDER BY seq', [limit]);
  return rows.map((row) => ({ seq: row.seq, type: row.type, at: row.occurred_at, projectId: row.project_id, workItemId: row.work_item_id, resourceId: row.resource_id, actor: { kind: row.actor_kind, id: row.actor_id }, payload: row.payload }));
}

/** Answers one read of the API. Throws HttpError for what is not there. */
export async function route(ctx: ApiContext, url: URL): Promise<unknown> {
  if (!url.pathname.startsWith(`${API_PREFIX}/`)) return notFound('That address');
  const [resource, id, ...more] = url.pathname.slice(API_PREFIX.length + 1).split('/').map(decodeURIComponent);
  if (more.length > 0 || id === '') return notFound('That address');
  switch (resource) {
    case 'summary':
      return id === undefined ? summary(ctx) : notFound('That address');
    case 'projects': {
      const list = await projects(ctx, id);
      return id === undefined ? list : (list[0] ?? notFound(`Project ${id}`));
    }
    case 'environments':
      return id === undefined ? environments(ctx) : environmentDetail(ctx, id);
    case 'work-items':
      return id === undefined ? workItems(ctx, url) : workItemDetail(ctx, id);
    case 'inbox':
      return id === undefined ? inboxView(ctx) : notFound('That address');
    case 'workers':
      return id === undefined ? workers(ctx) : notFound('That address');
    case 'events':
      return id === undefined ? events(ctx, url) : notFound('That address');
    default:
      return notFound('That address');
  }
}

const HEADERS = { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', 'x-content-type-options': 'nosniff' };

export function createApiServer(ctx: ApiContext): http.Server {
  const server = http.createServer((request, response) => {
    const send = (status: number, body: unknown, extra: Record<string, string> = {}): void => {
      response.writeHead(status, { ...HEADERS, ...extra });
      response.end(JSON.stringify(body));
    };
    const address = server.address();
    const port = typeof address === 'object' && address ? address.port : 0;
    const refused = refusal(request, port, ctx.token);
    if (refused) return send(refused.status, { error: refused.error }, refused.allow ? { allow: refused.allow } : {});
    route(ctx, new URL(request.url ?? '/', `http://127.0.0.1:${port}`)).then(
      (body) => send(200, body),
      (error: unknown) => (error instanceof HttpError ? send(error.status, { error: error.message }) : send(500, { error: 'The harness could not answer that.' })),
    );
  });
  return server;
}

/**
 * The token of this installation: a file next to the env file, outside the repository and the data
 * directory, created the first time. An agent cannot read it: its guard only lets it read its worktree.
 */
export function apiToken(envFile: string): { token: string; file: string; created: boolean } {
  const file = path.join(path.dirname(envFile), 'api-token');
  if (fs.existsSync(file)) {
    const token = fs.readFileSync(file, 'utf8').trim();
    if (token.length >= 32) return { token, file, created: false };
  }
  const token = crypto.randomBytes(32).toString('hex');
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, `${token}\n`, { mode: 0o600 });
  return { token, file, created: true };
}

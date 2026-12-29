// Jira behind the tracker interface (WP-ADR-051): the adapter against a stand-in server, as Cloud and
// as Data Center, and a ticket approved all the way into it.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { after, afterEach, before, beforeEach, describe, test } from 'node:test';
import { decideApproval, inbox } from '../src/approvals.ts';
import type { Pool } from '../src/db/pool.ts';
import { profileProblems } from '../src/profile-file.ts';
import { upsertProject } from '../src/projects.ts';
import { submit, type WorkItemEnvelope } from '../src/queue.ts';
import { fileTicket, issueOfApproval, trackerFor } from '../src/tickets.ts';
import { readTicketFolder, writeTicketFolder } from '../src/tracker/draft.ts';
import { JiraAdapter } from '../src/tracker/jira.ts';
import { RedmineAdapter } from '../src/tracker/redmine.ts';
import { targetOf, TrackerError, trackerProfileProblems, type TrackerProfile } from '../src/tracker/types.ts';
import { openTestPool, resetTables } from './helpers/db.ts';
import { makeProject, type TestProject } from './helpers/project.ts';

const TOKEN = 'fakeJiraTokenForTests0123456789abcdef';
const USER = 'qa-bot@example.com';

interface FakeIssue {
  key: string;
  summary: string;
  description: string;
  project: string;
  issuetype: string;
  priority: string;
  status: string;
  category: string;
  resolution: { name: string } | null;
  attachments: Array<{ filename: string; content: string }>;
}

/** A Jira that keeps what it is sent: enough of the REST API for the adapter, nothing else. */
class FakeJira {
  readonly issues: FakeIssue[] = [];
  readonly requests: Array<{ method: string; path: string; authorization: string | undefined; body: unknown }> = [];
  /** cloud signs with the account and its token and searches with the newer address; datacenter takes the token alone. */
  mode: 'cloud' | 'datacenter' = 'cloud';
  redirect = false;
  refuseAttachments = false;
  private readonly server = http.createServer((request, response) => this.handle(request, response));
  url = '';

  async start(): Promise<void> {
    await new Promise<void>((resolve) => this.server.listen(0, '127.0.0.1', resolve));
    this.url = `http://127.0.0.1:${(this.server.address() as AddressInfo).port}`;
  }

  async stop(): Promise<void> {
    this.server.closeAllConnections();
    await new Promise((resolve) => this.server.close(resolve));
  }

  reset(mode: 'cloud' | 'datacenter' = 'cloud'): void {
    this.issues.length = 0;
    this.requests.length = 0;
    this.mode = mode;
    this.redirect = false;
    this.refuseAttachments = false;
  }

  get writes(): number {
    return this.requests.filter((request) => request.method !== 'GET' && !request.path.includes('/search')).length;
  }

  private handle(request: http.IncomingMessage, response: http.ServerResponse): void {
    const chunks: Buffer[] = [];
    request.on('data', (chunk: Buffer) => chunks.push(chunk));
    request.on('end', () => {
      const raw = Buffer.concat(chunks);
      const url = new URL(request.url ?? '/', this.url);
      const isJson = String(request.headers['content-type'] ?? '').startsWith('application/json');
      const body: unknown = isJson && raw.length > 0 ? JSON.parse(raw.toString('utf8')) : null;
      this.requests.push({ method: request.method ?? '', path: `${url.pathname}${url.search}`, authorization: request.headers.authorization, body });
      const send = (status: number, json?: unknown, headers: Record<string, string> = {}) => {
        response.writeHead(status, { 'content-type': 'application/json', ...headers });
        response.end(json === undefined ? '' : JSON.stringify(json));
      };
      if (this.redirect) return send(302, undefined, { location: 'http://127.0.0.1:1/elsewhere' });
      const expected = this.mode === 'cloud' ? `Basic ${Buffer.from(`${USER}:${TOKEN}`).toString('base64')}` : `Bearer ${TOKEN}`;
      if (request.headers.authorization !== expected) return send(401, { errorMessages: ['You are not authenticated.'] });

      const view = (issue: FakeIssue) => ({ id: issue.key.split('-')[1], key: issue.key, fields: { summary: issue.summary, status: { name: issue.status, statusCategory: { key: issue.category } }, resolution: issue.resolution } });
      if (request.method === 'GET' && url.pathname === '/rest/api/2/myself') return send(200, this.mode === 'cloud' ? { accountId: 'abc', displayName: 'QA Bot', emailAddress: USER } : { name: 'qa-bot', key: 'qa-bot' });
      const project = /^\/rest\/api\/2\/project\/([^/]+)$/.exec(url.pathname);
      if (request.method === 'GET' && project) {
        if (project[1] !== 'SHOP') return send(404, { errorMessages: [`No project could be found with key '${project[1]}'.`] });
        return send(200, { id: '10000', key: 'SHOP', name: 'Shop', issueTypes: [{ id: '10004', name: 'Bug' }, { id: '10001', name: 'Task' }] });
      }
      const search = this.mode === 'cloud' ? '/rest/api/3/search/jql' : '/rest/api/2/search';
      if (request.method === 'POST' && (url.pathname === '/rest/api/3/search/jql' || url.pathname === '/rest/api/2/search')) {
        // Each product answers at its own address only.
        if (url.pathname !== search) return send(this.mode === 'cloud' ? 410 : 404, { errorMessages: ['The requested API is not available here.'] });
        const jql = String((body as { jql?: unknown }).jql ?? '');
        const words = (/summary ~ "([^"]*)"/.exec(jql)?.[1] ?? '').split(' ').filter(Boolean);
        const found = this.issues.filter((issue) => jql.includes(`project = "${issue.project}"`) && words.every((word) => issue.summary.toLowerCase().includes(word)));
        return send(200, { issues: found.map(view) });
      }
      if (request.method === 'POST' && url.pathname === '/rest/api/2/issue') {
        const fields = (body as { fields: Record<string, any> }).fields;
        if (!String(fields.summary ?? '').trim()) return send(400, { errorMessages: [], errors: { summary: 'You must specify a summary of the issue.' } });
        const issue: FakeIssue = { key: `SHOP-${101 + this.issues.length}`, summary: fields.summary, description: fields.description, project: fields.project.key, issuetype: fields.issuetype.id, priority: fields.priority.id, status: 'To Do', category: 'new', resolution: null, attachments: [] };
        this.issues.push(issue);
        return send(201, { id: issue.key.split('-')[1], key: issue.key, self: `${this.url}/rest/api/2/issue/${issue.key}` });
      }
      const attach = /^\/rest\/api\/2\/issue\/([^/]+)\/attachments$/.exec(url.pathname);
      if (request.method === 'POST' && attach) {
        const issue = this.issues.find((entry) => entry.key === attach[1]);
        if (!issue) return send(404, { errorMessages: ['Issue Does Not Exist'] });
        if (request.headers['x-atlassian-token'] !== 'no-check') return send(403, { errorMessages: ['XSRF check failed'] });
        if (this.refuseAttachments) return send(413, { errorMessages: ['The attachment is too large.'] });
        const form = raw.toString('latin1');
        const part = /name="file"; filename="([^"]+)"\r\n(?:[^\r\n]+\r\n)*\r\n([\s\S]*?)\r\n--/.exec(form);
        if (!String(request.headers['content-type']).startsWith('multipart/form-data; boundary=') || !part) return send(400, { errorMessages: ['No file was sent.'] });
        issue.attachments.push({ filename: part[1]!, content: part[2]! });
        return send(200, [{ id: '1', filename: part[1], size: part[2]!.length }]);
      }
      const single = /^\/rest\/api\/2\/issue\/([^/]+)$/.exec(url.pathname);
      if (request.method === 'GET' && single) {
        const issue = this.issues.find((entry) => entry.key === single[1]);
        return issue ? send(200, view(issue)) : send(404, { errorMessages: ['Issue Does Not Exist'] });
      }
      return send(404, { errorMessages: ['Not here.'] });
    });
  }
}

const jira = new FakeJira();
const profile = (overrides: Partial<TrackerProfile> = {}): TrackerProfile => ({ kind: 'jira', url: jira.url, project: 'SHOP', issueType: 10004, user: USER, deployment: 'cloud', ...overrides });
const adapter = (overrides: Partial<TrackerProfile> = {}, token = TOKEN) => new JiraAdapter(profile(overrides), token, 5_000);
const DRAFT = { subject: 'Shop - QA: "total with discount" loses one cent (AND more)', priority: 'high' as const, description: 'h2. Summary\n\nThe total is one cent short.' };

before(async () => {
  await jira.start();
});
after(async () => {
  await jira.stop();
});

describe('the Jira adapter', () => {
  beforeEach(() => jira.reset());

  test('creating an issue sends the draft with the ids of the profile, then attaches its files', async () => {
    const issue = await adapter().create(DRAFT, [{ filename: 'suite-output.txt', content: Buffer.from('1 failing\nline two') }, { filename: 'response.json', content: Buffer.from('{"total":16.98}') }]);
    assert.deepEqual(issue, { id: 'SHOP-101', url: `${jira.url}/browse/SHOP-101`, subject: DRAFT.subject, status: 'To Do', closed: false });
    const [created] = jira.issues;
    assert.deepEqual([created!.project, created!.issuetype, created!.priority, created!.description], ['SHOP', '10004', '2', DRAFT.description], 'the description travels as text, and every id as Jira writes ids');
    assert.deepEqual(created!.attachments, [{ filename: 'suite-output.txt', content: '1 failing\nline two' }, { filename: 'response.json', content: '{"total":16.98}' }]);
    assert.deepEqual(jira.requests.map((request) => `${request.method} ${request.path.split('?')[0]}`), ['POST /rest/api/2/issue', 'POST /rest/api/2/issue/SHOP-101/attachments', 'POST /rest/api/2/issue/SHOP-101/attachments', 'GET /rest/api/2/issue/SHOP-101']);

    await adapter({ priorities: { high: 10200 } }).create({ ...DRAFT, subject: 'Another one' }, []);
    assert.equal(jira.issues[1]!.priority, '10200', 'a site with its own priorities names their ids in the profile');
    const stock = ['low', 'normal', 'high', 'urgent', 'immediate'] as const;
    for (const priority of stock) await adapter().create({ ...DRAFT, subject: `p ${priority}`, priority }, []);
    assert.deepEqual(jira.issues.slice(2).map((entry) => entry.priority), ['4', '3', '2', '1', '1']);
    await assert.rejects(adapter().create({ ...DRAFT, subject: '  ' }, []), /Jira refused to create the issue \(HTTP 400\)\. summary: You must specify a summary/);
  });

  test('an attachment that is refused says the issue exists, and approving again links it', async () => {
    jira.refuseAttachments = true;
    const failed = await adapter().create(DRAFT, [{ filename: 'big.log', content: Buffer.from('x') }]).then(() => null, (error: Error) => error);
    assert.ok(failed instanceof TrackerError);
    assert.match(failed.message, /Jira created SHOP-101 \(.*\/browse\/SHOP-101\) and then stopped: Jira refused to attach big\.log \(HTTP 413\)\. The attachment is too large\. Attach what is missing by hand/);
    assert.equal(jira.issues.length, 1);

    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'harness-jira-'));
    try {
      const filed = await fileTicket(adapter(), writeTicketFolder(dir, DRAFT, [{ filename: 'big.log', content: Buffer.from('x') }]));
      assert.deepEqual([filed.created, filed.issue.id], [false, 'SHOP-101'], 'the issue with that subject is found: no second one');
      assert.equal(jira.issues.length, 1);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  test('searching asks each product at its own address, with the words of the subject and nothing an operator could hide in', async () => {
    await adapter().create(DRAFT, []);
    await adapter().create({ ...DRAFT, subject: 'Shop - QA: stock goes negative' }, []);
    jira.issues[1]!.status = 'Done';
    jira.issues[1]!.category = 'done';
    jira.requests.length = 0;

    const found = await adapter().search(DRAFT.subject);
    assert.deepEqual(found.map((issue) => [issue.id, issue.status, issue.closed]), [['SHOP-101', 'To Do', false]]);
    const [asked] = jira.requests;
    assert.equal(asked!.path, '/rest/api/3/search/jql');
    assert.deepEqual(asked!.body, { jql: 'project = "SHOP" AND summary ~ "shop qa total with discount loses one cent and more" ORDER BY created DESC', fields: ['summary', 'status', 'resolution'], maxResults: 100 });
    assert.deepEqual((await adapter().search('stock negative')).map((issue) => [issue.id, issue.closed]), [['SHOP-102', true]], 'an issue in a done status is closed');
    assert.equal((await adapter().search('"" -- ::')).length, 2, 'a text without words asks for the project');

    jira.reset('datacenter');
    await adapter({ user: undefined, deployment: 'datacenter' }).create(DRAFT, []);
    jira.issues[0]!.resolution = { name: 'Fixed' };
    jira.requests.length = 0;
    const onServer = await adapter({ user: undefined, deployment: 'datacenter' }).search('total discount');
    assert.deepEqual(onServer.map((issue) => [issue.id, issue.closed]), [['SHOP-101', true]], 'a resolution closes an issue of a classic workflow');
    assert.equal(jira.requests[0]!.path, '/rest/api/2/search');
    assert.equal(jira.requests[0]!.authorization, `Bearer ${TOKEN}`, 'Data Center takes the personal access token on its own');
    await assert.rejects(adapter({ user: undefined, deployment: 'cloud' }).search('total'), /Jira refused to search its issues \(HTTP 404\)/, 'the wrong product for the address is said, not guessed around');
  });

  test('which product answers is the profile\'s to say, or the address\'s', async () => {
    const searchPath = async (overrides: Partial<TrackerProfile>, mode: 'cloud' | 'datacenter') => {
      jira.reset(mode);
      await new JiraAdapter({ kind: 'jira', url: jira.url, project: 'SHOP', issueType: 10004, ...overrides }, TOKEN, 5_000).search('x y');
      return jira.requests[0]!.path;
    };
    assert.equal(await searchPath({}, 'datacenter'), '/rest/api/2/search', 'an address that is not atlassian.net is Data Center unless the profile says otherwise');
    assert.equal(await searchPath({ user: USER, deployment: 'cloud' }, 'cloud'), '/rest/api/3/search/jql');
  });

  test('the status of an issue, the account and the project are read without writing', async () => {
    await adapter().create(DRAFT, []);
    jira.requests.length = 0;
    assert.deepEqual(await adapter().status('SHOP-101'), { id: 'SHOP-101', url: `${jira.url}/browse/SHOP-101`, subject: DRAFT.subject, status: 'To Do', closed: false });
    assert.equal(await adapter().status('SHOP-999'), null);
    for (const id of ['101', 'shop-101', 'SHOP-', 'SHOP-1/../../2']) await assert.rejects(adapter().status(id), /A Jira issue is named by its key, such as SHOP-123/);

    assert.deepEqual(await adapter().probe(), { user: 'QA Bot', project: { id: '10000', name: 'Shop' }, issueType: 'Bug' });
    assert.equal((await adapter({ issueType: 999 }).probe()).issueType, null);
    await assert.rejects(adapter({ project: 'NOPE' }).probe(), /Jira refused to read the project NOPE \(HTTP 404\).*No project could be found with key 'NOPE'/);
    assert.equal(jira.writes, 0);

    jira.reset('datacenter');
    assert.equal((await adapter({ user: undefined, deployment: 'datacenter' }).probe()).user, 'qa-bot', 'Data Center names the account by its user name');
  });

  test('a credential that is not accepted is said without showing it; a redirect is never followed', async () => {
    const refused = await adapter({}, 'another-token-000000000000').probe().then(() => null, (error: Error) => error);
    assert.ok(refused instanceof TrackerError);
    assert.match(refused.message, /Jira refused to identify the account of the token \(HTTP 401\)\. The credential was not accepted\. You are not authenticated\./);
    const withoutUser = await adapter({ user: undefined }).probe().then(() => null, (error: Error) => error);
    assert.match(withoutUser!.message, /Jira Cloud signs with the account too: set "user" in the tracker of the profile/);
    for (const error of [refused, withoutUser!]) {
      assert.ok(!error.message.includes(TOKEN) && !error.message.includes('another-token-000000000000') && !error.message.includes(Buffer.from(`${USER}:${TOKEN}`).toString('base64')));
    }

    jira.redirect = true;
    await assert.rejects(adapter().create(DRAFT, []), /HTTP 302\)\. The server redirected the request; check the URL of the tracker/);
    assert.equal(jira.requests.filter((request) => request.method === 'POST').length, 1, 'asked once, and not wherever it pointed');

    assert.throws(() => new JiraAdapter(profile({ url: 'http://jira.example.com' }), TOKEN), /must be https \(plain http only for a loopback address\)/);
    assert.throws(() => new JiraAdapter(profile({ url: 'not a url' }), TOKEN), /is not a URL/);
    assert.throws(() => new JiraAdapter(profile(), '   '), /The Jira token is empty/);
    assert.throws(() => new JiraAdapter(profile({ project: 'shop' }), TOKEN), /named by its key, in capital letters: shop/);
    await assert.rejects(new JiraAdapter(profile({ url: 'http://127.0.0.1:9' }), TOKEN, 2_000).search('a b'), /Jira did not answer \(POST \/rest\/api\/3\/search\/jql\)/);
  });
});

describe('a project names its tracker', () => {
  test('Redmine or Jira, in the profile; what is wrong is said in words', () => {
    assert.deepEqual(trackerProfileProblems({ kind: 'redmine', url: 'https://tracker.example.com', project: 'shop', issueType: 1 }), []);
    assert.deepEqual(trackerProfileProblems({ kind: 'jira', url: 'https://example.atlassian.net', project: 'SHOP', issueType: 10004, user: USER, secret: 'SHOP_JIRA_TOKEN', priorities: { high: 2 } }), []);
    assert.deepEqual(trackerProfileProblems({ kind: 'jira', url: 'https://jira.example.com', project: 'SHOP', issueType: 10004, deployment: 'datacenter' }), []);

    const text = (value: unknown) => trackerProfileProblems(value).join('\n');
    assert.match(text({ kind: 'bugzilla', url: 'https://x.example.com', project: 'a', issueType: 1 }), /tracker needs kind \(redmine or jira\), url, project and issueType/);
    assert.match(text({ kind: 'jira', url: 'https://example.atlassian.net', project: 'SHOP' }), /tracker needs kind/);
    assert.match(text({ kind: 'jira', url: 'https://example.atlassian.net', project: 'shop-api', issueType: 1 }), /tracker\.project is the key of the Jira project, in capital letters/);
    assert.match(text({ kind: 'jira', url: 'https://example.atlassian.net', project: 'SHOP', issueType: 1, deployment: 'server' }), /tracker\.deployment is cloud or datacenter/);
    assert.match(text({ kind: 'jira', url: 'https://example.atlassian.net', project: 'SHOP', issueType: 1, secret: 'jira token' }), /tracker\.secret is the name of a secret/);
    assert.match(text({ kind: 'redmine', url: 'https://tracker.example.com', project: 'shop', issueType: 1, user: USER }), /tracker\.user and tracker\.deployment apply to Jira only/);
    assert.match(text({ kind: 'redmine', url: 'https://tracker.example.com', project: 'shop', issueType: 1, priorities: { blocker: 1 } }), /tracker\.priorities maps low, normal, high, urgent, immediate/);
    assert.ok(profileProblems({ id: 'shop', tracker: { kind: 'jira', url: 'https://example.atlassian.net', project: 'shop', issueType: 1 } }).some((problem) => problem.startsWith('tracker.project')), 'checked with the rest of the profile');
  });

  test('each tracker signs with its own secret, or with the one the profile names', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'harness-jira-secret-'));
    const file = (name: string, value: string) => {
      fs.writeFileSync(path.join(dir, name), `${value}\n`);
      return path.join(dir, name);
    };
    const saved = { ...process.env };
    try {
      process.env.HARNESS_SECRET_JIRA_API_TOKEN_FILE = file('jira.txt', TOKEN);
      process.env.HARNESS_SECRET_SHOP_JIRA_TOKEN_FILE = file('shop.txt', 'the-token-of-another-site');
      process.env.HARNESS_REDMINE_KEY_FILE = file('redmine.txt', 'a-redmine-key');
      assert.ok(trackerFor(profile({ url: 'https://example.atlassian.net' })) instanceof JiraAdapter);
      assert.ok(trackerFor(profile({ url: 'https://example.atlassian.net', secret: 'SHOP_JIRA_TOKEN' })) instanceof JiraAdapter);
      assert.ok(trackerFor({ kind: 'redmine', url: 'https://tracker.example.com', project: 'shop', issueType: 1 }) instanceof RedmineAdapter);
      delete process.env.HARNESS_SECRET_JIRA_API_TOKEN_FILE;
      assert.throws(() => trackerFor(profile({ url: 'https://example.atlassian.net', secret: 'NOT_CONFIGURED_HERE' })), /HARNESS_SECRET_NOT_CONFIGURED_HERE_FILE is not set/);
    } finally {
      for (const key of ['HARNESS_SECRET_JIRA_API_TOKEN_FILE', 'HARNESS_SECRET_SHOP_JIRA_TOKEN_FILE', 'HARNESS_REDMINE_KEY_FILE']) {
        if (saved[key] === undefined) delete process.env[key];
        else process.env[key] = saved[key];
      }
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('a ticket approved into Jira', () => {
  let pool: Pool;
  let project: TestProject;
  let secretDir: string;

  before(async () => {
    pool = await openTestPool();
    secretDir = fs.mkdtempSync(path.join(os.tmpdir(), 'harness-jira-flow-'));
    fs.writeFileSync(path.join(secretDir, 'token.txt'), `${TOKEN}\n`);
    // The token of this machine is never used here: the tests talk to the stand-in with a made-up one.
    process.env.HARNESS_SECRET_JIRA_API_TOKEN_FILE = path.join(secretDir, 'token.txt');
  });
  after(async () => {
    delete process.env.HARNESS_SECRET_JIRA_API_TOKEN_FILE;
    fs.rmSync(secretDir, { recursive: true, force: true });
    await pool.end();
  });
  beforeEach(async () => {
    jira.reset();
    await resetTables(pool);
    project = await makeProject(pool, 'demo', { tracker: profile() });
  });
  afterEach(() => project.cleanup());

  function ticketApproval(id: string): WorkItemEnvelope {
    const folder = writeTicketFolder(path.join(project.dataDir, 'tickets', 'TK-1'), DRAFT, [{ filename: 'suite-output.txt', content: Buffer.from('1 failing') }]);
    const ticket = { id: 'TK-1', dir: folder.dir, draft_sha256: folder.hash, subject: DRAFT.subject, priority: DRAFT.priority, attachments: ['suite-output.txt'], tracker: targetOf(profile()), key: 'k1', tests: [], test_keys: [], qa_item: null };
    return {
      id, type: 'approval', pool: 'human', project_id: 'demo', risk: 'R1', idempotency_key: `demo:ticket:${id}`, goal: `Register a product bug in jira: ${DRAFT.subject}`,
      inputs: [{ kind: 'ticket_draft', dir: folder.dir, sha256: folder.hash }], scope: { allow: ['src/**'] }, deliverable: { kind: 'ticket' }, budget: { minutes_max: 60, on_exceed: 'escalate' },
      subject: null, note: 'Read the draft.', approves: 'ticket', ticket,
    };
  }

  test('the issue is created exactly as the draft reads, and its key goes into the ledger', async () => {
    await submit(pool, ticketApproval('AP-T'), new Date());
    const done = await decideApproval(pool, 'AP-T', 'approved', { kind: 'human', id: 'owner' }, undefined, new Date());
    assert.deepEqual([done.issue?.created, done.issue?.issue.id, done.issue?.issue.url], [true, 'SHOP-101', `${jira.url}/browse/SHOP-101`]);
    assert.match(done.notices[0]!, /^Created SHOP-101 in jira: .*\/browse\/SHOP-101$/);
    assert.deepEqual([jira.issues[0]!.summary, jira.issues[0]!.description, jira.issues[0]!.attachments.map((entry) => entry.filename)], [DRAFT.subject, readTicketFolder(path.join(project.dataDir, 'tickets', 'TK-1')).draft.description, ['suite-output.txt']]);
    assert.deepEqual(await issueOfApproval(pool, 'AP-T'), { issue: 'SHOP-101', url: `${jira.url}/browse/SHOP-101`, approval: 'AP-T' });
    const { rows } = await pool.query<{ payload: { tracker: { kind: string; project: string } } }>("SELECT payload FROM events WHERE type = 'tracker.issue_created'");
    assert.deepEqual([rows.length, rows[0]!.payload.tracker.kind, rows[0]!.payload.tracker.project], [1, 'jira', 'SHOP']);
    assert.deepEqual(await inbox(pool), []);
  });

  test('a project that moved to another Jira project is not written to with an old approval', async () => {
    await submit(pool, ticketApproval('AP-T'), new Date());
    await upsertProject(pool, 'demo', { ...project.profile, tracker: profile({ project: 'OTHER' }) }, new Date());
    await assert.rejects(decideApproval(pool, 'AP-T', 'approved', { kind: 'human', id: 'owner' }, undefined, new Date()), /no longer registers its bugs in jira .* \(project SHOP\)/);
    assert.equal(jira.writes, 0);
  });
});

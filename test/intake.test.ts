// Merge requests that get their QA on their own (WP-ADR-053): an event is believed only when it
// proves where it comes from, it only says which merge request to look at, and polling takes the same
// path for a machine the host cannot reach.
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import type { AddressInfo } from 'node:net';
import path from 'node:path';
import { after, afterEach, before, beforeEach, describe, test } from 'node:test';
import type { CodeHostFactory } from '../src/codehost.ts';
import { mergeRequestOf } from '../src/codehost.ts';
import { GitLabHost } from '../src/codehost/gitlab.ts';
import { MAX_EVENT_AGE_SECONDS, readGitLabEvent, WebhookRefusal } from '../src/codehost/gitlab-webhook.ts';
import { codeHostProfileProblems, type CodeHostProfile, type IntakeSettings } from '../src/codehost/types.ts';
import type { Pool } from '../src/db/pool.ts';
import { git, headSha } from '../src/git.ts';
import { considerMergeRequest, mergeRequestChangeKey, pendingEvents, polledProjects, pollProject, processEvent, receiveEvent, recentEvents } from '../src/intake.ts';
import { createIntakeServer, MAX_EVENT_BYTES, type IntakeServer } from '../src/intake-server.ts';
import { upsertProject } from '../src/projects.ts';
import { upsertResource } from '../src/qa/resources.ts';
import { getWorkItem, listItems } from '../src/queue.ts';
import { openTestPool, resetTables } from './helpers/db.ts';
import { FakeGitLab, TOKEN } from './helpers/fake-gitlab.ts';
import { logFileIn, publish, startGitServer, type GitServer } from './helpers/git-server.ts';
import { makeProject, type TestProject } from './helpers/project.ts';

const SIGNING = `whsec_${Buffer.from('a signing key for these tests 01').toString('base64')}`;
const READ_TOKEN = 'read-only-token-for-tests-0123456789';
const READ_USER = 'deploy-token-7';
const NOW = new Date('2026-12-29T18:00:00Z');

function sign(body: string, options: { id?: string; at?: Date; secret?: string } = {}): Record<string, string> {
  const id = options.id ?? crypto.randomUUID();
  const timestamp = String(Math.floor((options.at ?? NOW).getTime() / 1000));
  const key = Buffer.from((options.secret ?? SIGNING).slice('whsec_'.length), 'base64');
  const signature = crypto.createHmac('sha256', key).update(`${id}.${timestamp}.${body}`).digest('base64');
  return { 'webhook-id': id, 'webhook-timestamp': timestamp, 'webhook-signature': `v1,${signature}`, 'x-gitlab-event': 'Merge Request Hook', 'content-type': 'application/json' };
}

/** What a host sends about a merge request. The commit it names is never the one the harness tests. */
const mergeRequestEvent = (iid: number, action: string, extra: Record<string, unknown> = {}): string =>
  JSON.stringify({ object_kind: 'merge_request', event_type: 'merge_request', user: { name: 'A Person', email: 'person@example.com' }, project: { id: 125 }, object_attributes: { iid, action, last_commit: { id: 'f'.repeat(40) }, ...extra } });

describe('an event proves where it comes from', () => {
  const body = mergeRequestEvent(7, 'open');
  const read = (secret: string, headers: Record<string, string>, text = body, now = NOW) => readGitLabEvent(secret, headers, Buffer.from(text), now);
  const refused = (work: () => unknown, status = 401) => assert.throws(work, (error: unknown) => error instanceof WebhookRefusal && error.status === status && (status !== 401 || error.message === 'The event was not accepted.'));

  test('with a signing token: a signature over the id, the date and the body, and a date that is recent', () => {
    assert.deepEqual(read(SIGNING, sign(body, { id: 'evt-1' })), { id: 'evt-1', kind: 'merge_request', action: 'open', mergeRequest: 7 });
    const two = sign(body, { id: 'evt-2' });
    assert.equal(read(SIGNING, { ...two, 'webhook-signature': `v1,${'A'.repeat(43)}= ${two['webhook-signature']}` }).id, 'evt-2', 'one of several signatures is enough');

    refused(() => read(SIGNING, sign(body), mergeRequestEvent(8, 'open')));
    refused(() => read(SIGNING, sign(body, { secret: `whsec_${Buffer.from('another key, of someone else 000').toString('base64')}` })));
    refused(() => read(SIGNING, { ...sign(body), 'webhook-id': 'another-id' }));
    refused(() => read(SIGNING, { ...sign(body), 'webhook-timestamp': String(Math.floor(NOW.getTime() / 1000) + 1) }), 401);
    const { 'webhook-signature': _, ...unsigned } = sign(body);
    refused(() => read(SIGNING, unsigned));
    refused(() => read(SIGNING, { ...unsigned, 'x-gitlab-token': SIGNING }), 401);
    refused(() => read(SIGNING, { 'content-type': 'application/json' }));

    const old = new Date(NOW.getTime() - (MAX_EVENT_AGE_SECONDS + 1) * 1000);
    refused(() => read(SIGNING, sign(body, { at: old })));
    refused(() => read(SIGNING, sign(body, { at: new Date(NOW.getTime() + (MAX_EVENT_AGE_SECONDS + 1) * 1000) })));
    assert.equal(read(SIGNING, sign(body, { id: 'evt-3', at: new Date(NOW.getTime() - (MAX_EVENT_AGE_SECONDS - 5) * 1000) })).id, 'evt-3', 'a copy of an old event cannot be sent again; a late one within the window can arrive');
  });

  test('with a plain secret: the token the host sends, for servers older than signatures', () => {
    const headers = { 'x-gitlab-token': 'a-plain-secret-token', 'x-gitlab-event-uuid': 'uuid-1', 'content-type': 'application/json' };
    assert.deepEqual(read('a-plain-secret-token', headers), { id: 'uuid-1', kind: 'merge_request', action: 'open', mergeRequest: 7 });
    assert.equal(read('a-plain-secret-token', { ...headers, 'idempotency-key': 'idem-1' }).id, 'idem-1', 'the id that stays the same across retries is preferred');
    refused(() => read('a-plain-secret-token', { ...headers, 'x-gitlab-token': 'a-plain-secret-tokeN' }));
    refused(() => read('a-plain-secret-token', { ...headers, 'x-gitlab-token': '' }));
    refused(() => read('a-plain-secret-token', sign(body)), 401);
    const { 'x-gitlab-event-uuid': _, ...noId } = headers;
    refused(() => read('a-plain-secret-token', noId), 400);
  });

  test('of what an event says, the harness reads which merge request it is about and nothing else', () => {
    const of = (payload: unknown) => read(SIGNING, sign(JSON.stringify(payload), { id: 'e' }), JSON.stringify(payload));
    assert.deepEqual(of({ object_kind: 'push', ref: 'refs/heads/main' }), { id: 'e', kind: 'push', action: null, mergeRequest: null });
    assert.deepEqual(of({ object_kind: 'merge_request', object_attributes: { iid: '7; DROP', action: 'UPDATE <b>' } }), { id: 'e', kind: 'merge_request', action: null, mergeRequest: null });
    assert.deepEqual(of({ object_kind: 'Merge Request <script>' }), { id: 'e', kind: 'unknown', action: null, mergeRequest: null });
    refused(() => read(SIGNING, sign('{ not json'), '{ not json'), 400);
    refused(() => read(SIGNING, sign('[1]'), '[1]'), 400);
  });

  test('the profile says which merge requests are taken, and how the harness hears of them', () => {
    const base = { kind: 'gitlab', url: 'https://gitlab.example.com', project: 'team/app' };
    assert.deepEqual(codeHostProfileProblems({ ...base, intake: { webhookSecret: 'APP_HOOK_SECRET', drafts: false, label: 'qa', queueClass: 'merge-request' } }), []);
    assert.deepEqual(codeHostProfileProblems({ ...base, intake: { poll: true } }), []);
    const text = (intake: unknown) => codeHostProfileProblems({ ...base, intake }).join('\n');
    assert.match(text({}), /codeHost\.intake needs webhookSecret .* or poll: true/);
    assert.match(text({ webhookSecret: 'whsec_abc' }), /codeHost\.intake\.webhookSecret is the name of a secret/);
    assert.match(text({ poll: 'yes' }), /codeHost\.intake\.poll and codeHost\.intake\.drafts are true or false/);
    assert.match(text('always'), /codeHost\.intake is \{ webhookSecret\?, poll\?, drafts\?, label\?, queueClass\? \}/);
  });
});

describe('a merge request that gets its QA on its own', () => {
  const gitlab = new FakeGitLab();
  let pool: Pool;
  let project: TestProject;
  let gitServer: GitServer;
  let mate: string;
  let bare: string;
  let head: string;
  const savedEnv: Record<string, string | undefined> = {};
  const hosts: CodeHostFactory = (profile) => new GitLabHost(profile, TOKEN, 5_000);
  const projectNow = () => ({ id: 'demo', profile: project.profile });

  function teammatePushes(text: string): string {
    fs.appendFileSync(path.join(mate, 'src', 'money.js'), `\n// ${text}\n`);
    git(mate, 'commit', '-q', '-am', text);
    const sha = headSha(mate);
    publish(mate, bare, { 'refs/merge-requests/7/head': sha, 'refs/merge-requests/8/head': sha, 'refs/heads/feature/rounding': sha });
    return sha;
  }

  const setIntake = async (intake: IntakeSettings | null, host: Partial<CodeHostProfile> = {}): Promise<void> => {
    const codeHost: CodeHostProfile = { kind: 'gitlab', url: gitlab.url, project: 'team/app', ...host, ...(intake ? { intake } : {}) };
    project.profile = { ...project.profile, upstream: { source: gitServer.url, ref: 'refs/heads/main', auth: { secret: 'TEAM_READ_TOKEN', user: READ_USER } }, codeHost };
    await upsertProject(pool, 'demo', project.profile, new Date());
  };
  const take = (body: string, options: { id?: string } = {}) => receiveEvent(pool, 'gitlab', 'demo', sign(body, options), Buffer.from(body), NOW);
  const qaItems = async () => (await listItems(pool, { limit: 50 })).filter((item) => item.type === 'qa').sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime());
  const intakeEvents = async () => (await pool.query<{ type: string; payload: Record<string, any> }>("SELECT type, payload FROM events WHERE type LIKE 'intake.%' ORDER BY seq")).rows;

  before(async () => {
    await gitlab.start();
    pool = await openTestPool();
  });
  after(async () => {
    await pool.end();
    await gitlab.stop();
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
    mate = path.join(project.dir, 'mate');
    git(project.dir, 'clone', '-q', '--no-checkout', bare, mate);
    git(mate, 'checkout', '-q', '-b', 'feature/rounding', 'origin/main');
    head = teammatePushes('round half up');
    gitServer = await startGitServer(bare, logFileIn(project.dir), { user: READ_USER, token: READ_TOKEN });
    fs.writeFileSync(path.join(project.dir, 'read-token.txt'), `${READ_TOKEN}\n`);
    fs.writeFileSync(path.join(project.dir, 'hook-secret.txt'), `${SIGNING}\n`);
    for (const [name, file] of [['HARNESS_SECRET_TEAM_READ_TOKEN_FILE', 'read-token.txt'], ['HARNESS_SECRET_APP_HOOK_SECRET_FILE', 'hook-secret.txt']] as const) {
      savedEnv[name] = process.env[name];
      process.env[name] = path.join(project.dir, file);
    }
    await setIntake({ webhookSecret: 'APP_HOOK_SECRET' });
    gitlab.open(7, head);
  });
  afterEach(async () => {
    for (const [name, value] of Object.entries(savedEnv)) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
    await gitServer.stop();
    project.cleanup();
  });

  test('an event is written down once, and nothing of the people it names is kept', async () => {
    const body = mergeRequestEvent(7, 'open');
    const first = await take(body, { id: 'evt-1' });
    assert.deepEqual([first.duplicate, first.event.status, first.event.kind, first.event.action, first.event.mergeRequest], [false, 'pending', 'merge_request', 'open', 7]);
    const again = await take(body, { id: 'evt-1' });
    assert.deepEqual([again.duplicate, again.event.id], [true, first.event.id], 'the host sending it again is the same event');
    const stored = await pool.query('SELECT * FROM intake_events');
    assert.equal(stored.rows.length, 1);
    assert.ok(!JSON.stringify(stored.rows).includes('person@example.com') && !JSON.stringify(await intakeEvents()).includes('person@example.com'));
    assert.deepEqual((await intakeEvents()).map((event) => event.type), ['intake.event_received']);
    assert.deepEqual(await pendingEvents(pool), [first.event.id]);
  });

  test('who cannot prove where they call from learns nothing: the same refusal for every reason', async () => {
    const body = mergeRequestEvent(7, 'open');
    const refusal = async (work: Promise<unknown>) => {
      const error = await work.then(() => null, (thrown: Error) => thrown);
      assert.ok(error instanceof WebhookRefusal, String(error));
      assert.deepEqual([error.status, error.message], [401, 'The event was not accepted.']);
    };
    await refusal(receiveEvent(pool, 'gitlab', 'demo', { ...sign(body), 'webhook-signature': 'v1,AAAA' }, Buffer.from(body), NOW));
    await refusal(receiveEvent(pool, 'gitlab', 'no-such-project', sign(body), Buffer.from(body), NOW));
    await refusal(receiveEvent(pool, 'gitlab', '../demo', sign(body), Buffer.from(body), NOW));
    await refusal(receiveEvent(pool, 'github', 'demo', sign(body), Buffer.from(body), NOW));
    await setIntake({ poll: true });
    await refusal(take(body));
    await setIntake(null);
    await refusal(take(body));
    await setIntake({ webhookSecret: 'NOT_ON_THIS_MACHINE' });
    await refusal(take(body));
    assert.equal((await pool.query('SELECT count(*)::int AS n FROM intake_events')).rows[0].n, 0);
  });

  test('an event only says which merge request to look at: QA is queued for the head the host names', async () => {
    const { event } = await take(mergeRequestEvent(7, 'open'), { id: 'evt-1' });
    const done = await processEvent(pool, event.id, NOW, hosts);
    assert.equal(done.status, 'queued');
    assert.match(done.outcome!, new RegExp(`^queued QA of merge request !7 at ${head.slice(0, 12)}$`));
    const [item] = await qaItems();
    assert.equal(done.workItemId, item!.id);
    assert.equal(mergeRequestOf(item!)!.head_sha, head, 'not the commit the event named');
    assert.equal((item!.envelope.subject as { commit: string }).commit, head);
    assert.deepEqual((await intakeEvents()).map((entry) => entry.type), ['intake.event_received', 'intake.queued']);
    assert.deepEqual(await pendingEvents(pool), []);
    assert.equal((await processEvent(pool, event.id, NOW, hosts)).status, 'queued', 'an event already acted on is not acted on again');
    assert.equal((await qaItems()).length, 1);

    const edited = await take(mergeRequestEvent(7, 'update'), { id: 'evt-2' });
    const same = await processEvent(pool, edited.event.id, NOW, hosts);
    assert.deepEqual([same.status, same.workItemId], ['ignored', item!.id]);
    assert.match(same.outcome!, /already has its QA/, 'a change of its title is not a new version');

    const next = teammatePushes('and never to a negative price');
    gitlab.open(7, next);
    const pushed = await take(mergeRequestEvent(7, 'update', { oldrev: head }), { id: 'evt-3' });
    // Later than the first: which version is the newer one is told by when each came in.
    const newer = await processEvent(pool, pushed.event.id, new Date(NOW.getTime() + 60_000), hosts);
    assert.equal(newer.status, 'queued');
    assert.match(newer.outcome!, new RegExp(`at ${next.slice(0, 12)}, superseding ${item!.id}$`));
    assert.equal((await getWorkItem(pool, item!.id))!.status, 'superseded');
  });

  test('a merge request that was closed or merged takes what was pending of it away', async () => {
    const opened = await take(mergeRequestEvent(7, 'open'), { id: 'evt-1' });
    await processEvent(pool, opened.event.id, NOW, hosts);
    const [item] = await qaItems();
    gitlab.open(7, head, { state: 'merged' });
    const merged = await take(mergeRequestEvent(7, 'merge'), { id: 'evt-2' });
    const done = await processEvent(pool, merged.event.id, NOW, hosts);
    assert.equal(done.status, 'ignored');
    assert.equal(done.outcome, `merge request !7 is merged; cancelled what was pending of it: ${item!.id}`);
    assert.equal((await getWorkItem(pool, item!.id))!.status, 'cancelled');
    const cancelled = (await pool.query<{ payload: Record<string, unknown> }>("SELECT payload FROM events WHERE type = 'work_item.cancelled'")).rows;
    assert.deepEqual(cancelled.map((row) => [row.payload.key, row.payload.reason, row.payload.was]), [[mergeRequestChangeKey('demo', 7), 'merge request !7 is merged', 'queued']]);
  });

  test('a draft, a merge request without the label, another kind of event: left alone, and the reason kept', async () => {
    const outcomeOf = async (body: string) => {
      const { event } = await take(body);
      return processEvent(pool, event.id, NOW, hosts);
    };
    gitlab.open(7, head, { draft: true });
    assert.deepEqual([(await outcomeOf(mergeRequestEvent(7, 'open'))).outcome], ['merge request !7 was left alone: it is a draft']);
    await setIntake({ webhookSecret: 'APP_HOOK_SECRET', label: 'QA' });
    gitlab.open(7, head, { labels: ['backend'] });
    assert.equal((await outcomeOf(mergeRequestEvent(7, 'update'))).outcome, 'merge request !7 was left alone: it does not carry the label "QA"');
    assert.equal((await outcomeOf(JSON.stringify({ object_kind: 'pipeline', object_attributes: { status: 'success' } }))).outcome, 'the harness does not act on pipeline events');
    assert.equal((await outcomeOf(mergeRequestEvent(99, 'open'))).outcome, 'the host has no merge request !99');
    gitlab.open(9, head, { source_project_id: 44, labels: ['qa'] });
    assert.match((await outcomeOf(mergeRequestEvent(9, 'open'))).outcome!, /comes from another project \(a fork\)/);
    assert.equal((await qaItems()).length, 0);

    gitlab.open(7, head, { labels: ['qa', 'backend'], draft: true });
    await setIntake({ webhookSecret: 'APP_HOOK_SECRET', label: 'QA', drafts: true, queueClass: 'hotfix' });
    const taken = await outcomeOf(mergeRequestEvent(7, 'update'));
    assert.equal(taken.status, 'queued', 'a profile that takes drafts takes it, whatever the case of the label');
    assert.deepEqual([(await qaItems())[0]!.envelope.queue_class, (await qaItems())[0]!.priority], ['hotfix', 0], 'with the queue class the profile gives to what comes in this way');
  });

  test('a host that does not answer leaves the event to be tried again', async () => {
    const { event } = await take(mergeRequestEvent(7, 'open'), { id: 'evt-1' });
    gitlab.redirect = true;
    const failed = await processEvent(pool, event.id, NOW, hosts);
    assert.equal(failed.status, 'failed');
    assert.match(failed.outcome!, /GitLab refused to read the merge request !7 \(HTTP 302\)/);
    assert.equal((await qaItems()).length, 0);
    gitlab.redirect = false;
    const retried = await processEvent(pool, event.id, NOW, hosts);
    assert.equal(retried.status, 'queued');
    assert.deepEqual((await intakeEvents()).map((entry) => entry.type), ['intake.event_received', 'intake.failed', 'intake.queued']);
  });

  describe('over the wire', () => {
    let intake: IntakeServer;
    let base: string;
    const logged: string[] = [];
    const send = (body: string, headers: Record<string, string>, route = '/hooks/gitlab/demo', method = 'POST') => fetch(`${base}${route}`, { method, headers, ...(method === 'POST' ? { body } : {}) });

    beforeEach(async () => {
      logged.length = 0;
      intake = createIntakeServer({ db: pool, now: () => NOW, log: (message) => logged.push(message), hosts });
      await new Promise<void>((resolve) => intake.server.listen(0, '127.0.0.1', resolve));
      base = `http://127.0.0.1:${(intake.server.address() as AddressInfo).port}`;
    });
    afterEach(async () => {
      await intake.idle();
      intake.server.closeAllConnections();
      await new Promise((resolve) => intake.server.close(resolve));
    });

    test('an event is answered at once and acted on after the answer; sent again, it changes nothing', async () => {
      const body = mergeRequestEvent(7, 'open');
      const headers = sign(body, { id: 'evt-1' });
      const first = await send(body, headers);
      assert.equal(first.status, 202);
      assert.deepEqual(await first.json(), { accepted: true, duplicate: false });
      assert.equal(first.headers.get('cache-control'), 'no-store');
      await intake.idle();
      assert.equal((await qaItems()).length, 1);
      assert.match(logged.join('\n'), /intake: event evt-1 of demo \(merge_request open\): queued, queued QA of merge request !7/);

      const again = await send(body, headers);
      assert.deepEqual([again.status, await again.json()], [202, { accepted: true, duplicate: true }]);
      await intake.idle();
      assert.equal((await qaItems()).length, 1);
      assert.equal((await recentEvents(pool, { projectId: 'demo' })).length, 1);
    });

    test('what is not an event of a host is refused before anything is read into the harness', async () => {
      const body = mergeRequestEvent(7, 'open');
      const status = async (response: Promise<Response>) => (await response).status;
      assert.equal(await status(send(body, { ...sign(body), 'webhook-signature': 'v1,AAAA' })), 401);
      assert.equal(await status(send(body, sign(body), '/hooks/gitlab/no-such-project')), 401, 'a project that is not there answers like a bad signature');
      assert.equal(await status(send(body, sign(body), '/hooks/gitlab/demo/extra')), 404);
      assert.equal(await status(send(body, sign(body), '/api/v1/summary')), 404, 'this door is not the API');
      assert.equal(await status(send(body, sign(body), '/hooks/gitlab/demo', 'GET')), 405);
      assert.equal(await status(send(body, { ...sign(body), 'content-type': 'application/x-www-form-urlencoded' })), 415);
      const huge = JSON.stringify({ object_kind: 'merge_request', filler: 'x'.repeat(MAX_EVENT_BYTES) });
      assert.equal(await send(huge, sign(huge)).then((response) => response.status, () => 413), 413);
      assert.equal(await status(send('{ not json', sign('{ not json'))), 400);
      await intake.idle();
      assert.equal((await pool.query('SELECT count(*)::int AS n FROM intake_events')).rows[0].n, 0);
      assert.equal((await qaItems()).length, 0);
    });

    test('events taken in by a receiver that stopped are acted on by the next one', async () => {
      await take(mergeRequestEvent(7, 'open'), { id: 'evt-left' });
      assert.equal((await qaItems()).length, 0);
      assert.equal(await intake.drain(), 1);
      assert.equal((await qaItems()).length, 1);
      assert.equal(await intake.drain(), 0);
    });
  });

  describe('polling, for a machine the host cannot reach', () => {
    test('the open merge requests into the base get their QA, by the same rules as an event', async () => {
      await setIntake({ poll: true });
      gitlab.open(8, head, { title: 'A draft', draft: true });
      gitlab.open(9, head, { source_project_id: 44 });
      gitlab.open(10, head, { target_branch: 'release' });
      gitlab.open(11, head, { state: 'closed' });

      const first = await pollProject(pool, projectNow(), NOW, hosts);
      assert.deepEqual([first.seen, first.problem, first.queued.map((entry) => entry.iid)], [3, null, [7]]);
      assert.deepEqual(first.left.sort((a, b) => a.iid - b.iid), [{ iid: 8, reason: 'it is a draft' }, { iid: 9, reason: 'it comes from another project (a fork)' }]);
      const [item] = await qaItems();
      assert.deepEqual([first.queued[0]!.id, mergeRequestOf(item!)!.iid], [item!.id, 7]);

      const second = await pollProject(pool, projectNow(), NOW, hosts);
      assert.deepEqual([second.seen, second.queued, second.left.map((entry) => entry.iid)], [3, [], [8, 9]], 'a head that has its QA is not queued again');
      assert.equal((await qaItems()).length, 1);
      assert.deepEqual((await intakeEvents()).filter((event) => event.type === 'intake.polled').map((event) => [event.payload.seen, event.payload.queued]), [[3, [7]], [3, []]]);
      assert.deepEqual((await polledProjects(pool)).map((entry) => entry.id), ['demo']);
    });

    test('only a project whose profile asks for it is polled, and a host that fails says so', async () => {
      const notAsked = await pollProject(pool, projectNow(), NOW, hosts);
      assert.match(notAsked.problem!, /the profile does not ask for polling/);
      assert.deepEqual(await polledProjects(pool), []);
      assert.ok(gitlab.requests.every((request) => !request.path.includes('state=opened')), 'the host was not asked');

      await setIntake({ poll: true });
      gitlab.redirect = true;
      const failed = await pollProject(pool, projectNow(), NOW, hosts);
      assert.match(failed.problem!, /GitLab refused to list the open merge requests \(HTTP 302\)/);
      assert.equal((await qaItems()).length, 0);
      gitlab.redirect = false;
      assert.equal((await considerMergeRequest(pool, projectNow(), 7, NOW, hosts)).status, 'queued');
    });
  });
});

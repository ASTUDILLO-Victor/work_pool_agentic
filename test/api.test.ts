// The harness's own HTTP API (WP-ADR-047): what it refuses before reading anything, and what it
// answers, over a real socket on the loopback interface.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import type http from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { after, afterEach, before, beforeEach, describe, test } from 'node:test';
import { pathToFileURL } from 'node:url';
import { apiToken, CONTENT_SECURITY_POLICY, createApiServer, refusal } from '../src/api/server.ts';
import { inbox } from '../src/approvals.ts';
import { REPO_ROOT } from '../src/config.ts';
import type { Pool } from '../src/db/pool.ts';
import { diffText, git, sha256 } from '../src/git.ts';
import { writeDraftFolder } from '../src/knowledge/draft.ts';
import { acquireLease } from '../src/leases.ts';
import { upsertProject } from '../src/projects.ts';
import { setResourceStatus, upsertResource } from '../src/qa/resources.ts';
import { completeItem, claimNext, getWorkItem, submit, type WorkItemEnvelope } from '../src/queue.ts';
import { STAGES } from '../src/timings.ts';
import { writeTicketFolder } from '../src/tracker/draft.ts';
import { registerWorker } from '../src/workers.ts';
import { openTestPool, resetTables } from './helpers/db.ts';
import { devEnvelope, makeProject, type TestProject } from './helpers/project.ts';

const TOKEN = 'test-token-0123456789abcdef0123456789abcdef';
let pool: Pool;
let project: TestProject;
let server: http.Server;
let base: string;
let port: number;

before(async () => {
  pool = await openTestPool();
});
after(async () => {
  await pool.end();
});
beforeEach(async () => {
  await resetTables(pool);
  project = await makeProject(pool, 'demo', {
    qa: {
      suite: { kind: 'node-test', repo: 'unused', ref: 'pinned-ref' },
      environment: { resourceId: 'qa-demo', composeFile: 'compose.qa.yaml', port: 45200, readyPath: '/health/ready', versionPath: '/version', readyTimeoutSeconds: 1 },
    },
    tracker: { kind: 'redmine', url: 'https://tracker.example.com', project: 'shop', issueType: 1 },
  });
  await upsertResource(pool, { id: 'qa-demo', projectId: 'demo', url: 'http://127.0.0.1:45200', baselineSha: 'base-0000' }, new Date());
  server = createApiServer({ db: pool, dataDir: project.dataDir, token: TOKEN, actor: { kind: 'human', id: 'owner (web)' }, now: () => new Date() });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  port = (server.address() as AddressInfo).port;
  base = `http://127.0.0.1:${port}`;
});
afterEach(async () => {
  server.closeAllConnections();
  await new Promise((resolve) => server.close(resolve));
  project.cleanup();
});

const get = (route: string, headers: Record<string, string> = { authorization: `Bearer ${TOKEN}` }) => fetch(`${base}${route}`, { headers });
const json = async <T = any>(route: string): Promise<T> => {
  const response = await get(route);
  assert.equal(response.status, 200, `${route} -> ${response.status}`);
  return (await response.json()) as T;
};

function approval(id: string, fields: Partial<WorkItemEnvelope> = {}): WorkItemEnvelope {
  return {
    id, type: 'approval', pool: 'human', project_id: 'demo', risk: 'R1', idempotency_key: `demo:approval:${id}`, goal: 'Approve the change',
    inputs: [{ kind: 'work_item', id }], scope: { allow: ['src/**'] }, deliverable: { kind: 'verdict' }, budget: { minutes_max: 60, on_exceed: 'escalate' },
    subject: null, note: 'QA passed', ...fields,
  };
}

describe('what the API refuses', () => {
  test('a call without the token, or with another one, learns nothing', async () => {
    const attempts: Array<Record<string, string>> = [{}, { authorization: 'Bearer wrong-token-wrong-token-wrong-token-0000' }, { authorization: TOKEN }, { authorization: `Basic ${TOKEN}` }];
    for (const headers of attempts) {
      const response = await get('/api/v1/summary', headers);
      assert.equal(response.status, 401);
      assert.deepEqual(Object.keys((await response.json()) as object), ['error']);
    }
    assert.equal((await get(`/api/v1/summary?token=${TOKEN}`, {})).status, 401, 'the token is never read from the address');
  });

  test('only this machine, by its own address, and never another site', () => {
    const request = (headers: Record<string, string>, method = 'GET') => refusal({ method, headers: { authorization: `Bearer ${TOKEN}`, host: `127.0.0.1:${port}`, ...headers } }, port, TOKEN);
    assert.equal(request({}), null);
    assert.equal(request({ host: `localhost:${port}` }), null);
    assert.equal(request({ origin: `http://127.0.0.1:${port}` }), null, 'the screen served from here');
    assert.equal(request({ host: 'harness.example.com' })?.status, 403, 'a name rebound to this machine');
    assert.equal(request({ host: `127.0.0.1:${port + 1}` })?.status, 403);
    assert.equal(request({ origin: 'https://evil.example.com' })?.status, 403, 'a page of another site');
    assert.equal(request({}, 'POST'), null, 'whether an address takes a POST is decided by the route');
    assert.deepEqual(request({}, 'DELETE'), { status: 405, error: 'Only GET and POST are supported.', allow: 'GET, POST' });
    assert.equal(request({ origin: 'https://evil.example.com' }, 'POST')?.status, 403);
  });

  test('over the wire: another method is 405, an unknown address 404, and nothing is cached or shared', async () => {
    const posted = await fetch(`${base}/api/v1/summary`, { method: 'POST', headers: { authorization: `Bearer ${TOKEN}`, 'content-type': 'application/json' }, body: '{}' });
    assert.equal(posted.status, 405, 'an address that only reads');
    assert.equal(posted.headers.get('allow'), 'GET');
    assert.equal((await fetch(`${base}/api/v1/summary`, { method: 'DELETE', headers: { authorization: `Bearer ${TOKEN}` } })).status, 405);
    for (const route of ['/api', '/api/v2/summary', '/api/v1/nothing', '/api/v1/summary/extra', '/api/v1/work-items/WI-nope', '/api/v1/environments/qa-nope', '/api/v1/projects/nope']) {
      assert.equal((await get(route)).status, 404, route);
    }
    const ok = await get('/api/v1/summary');
    assert.equal(ok.headers.get('cache-control'), 'no-store');
    assert.equal(ok.headers.get('access-control-allow-origin'), null, 'no page of another site may read an answer');
    assert.match(ok.headers.get('content-type') ?? '', /^application\/json/);
  });
});

describe('what the API answers', () => {
  test('the summary counts items, the inbox, workers and environments', async () => {
    await submit(pool, devEnvelope('DEV-1'), new Date());
    await submit(pool, approval('AP-1'), new Date());
    await registerWorker(pool, { workerId: 'w-1', host: 'here', pid: 1, capabilities: ['git'] }, new Date());
    const body = await json('/api/v1/summary');
    assert.deepEqual(body.items, { queued: 2 });
    assert.deepEqual(body.inbox, { approvals: 1, deployments: 0 });
    assert.deepEqual(body.workers, { alive: 1, total: 1 });
    assert.deepEqual(body.environments, [{ id: 'qa-demo', projectId: 'demo', status: 'AVAILABLE' }]);
    assert.deepEqual(body.uncovered, [{ requires: ['provider:anthropic', 'git'], lacking: ['provider:anthropic'], items: 1 }], 'work no live worker can take');
    assert.ok(body.lastEvent > 0);
  });

  test('projects show what was registered, without their agent context', async () => {
    const [listed] = await json('/api/v1/projects');
    assert.equal(listed.id, 'demo');
    assert.equal(listed.defaultBranch, 'main');
    assert.deepEqual(listed.checks, ['node --test']);
    assert.deepEqual(listed.qa, { suite: { kind: 'node-test', repo: 'unused', ref: 'pinned-ref' }, environment: 'qa-demo', deployedBy: 'harness' });
    assert.deepEqual(listed.tracker, { kind: 'redmine', url: 'https://tracker.example.com', project: 'shop' });
    assert.equal(listed.context, undefined);
    assert.deepEqual(await json('/api/v1/projects/demo'), listed);
  });

  test('an environment shows its status, who holds it, why it is quarantined and its history', async () => {
    await acquireLease(pool, { kind: 'resource', targetId: 'qa-demo', holder: { kind: 'human', id: 'operator' }, term: { maxUntil: new Date(Date.now() + 60_000) }, now: new Date() });
    await setResourceStatus(pool, 'qa-demo', 'QUARANTINED', new Date(), undefined, { note: 'the baseline could not be restored' });
    await pool.query("INSERT INTO work_items (id, type, pool, project_id, risk, priority, requires, idempotency_key, envelope, created_at, updated_at) VALUES ('QA-1', 'qa', 'qa', 'demo', 'R1', 1, '{}', 'k', '{}', now(), now())");
    await pool.query("INSERT INTO qa_deployments (work_item_id, resource_id, purpose, adapter, commit_sha, verification_level, ok, started_at, finished_at, details) VALUES ('QA-1', 'qa-demo', 'candidate', 'docker-compose', 'abc', 'MACHINE_VERIFIED', true, now(), now(), '{}')");

    const [listed] = await json('/api/v1/environments');
    assert.equal(listed.status, 'QUARANTINED');
    assert.equal(listed.note, 'the baseline could not be restored');
    assert.equal(listed.lease.holder.id, 'operator');
    const detail = await json('/api/v1/environments/qa-demo');
    assert.equal(detail.baselineSha, 'base-0000');
    assert.deepEqual(detail.deployments.map((d: any) => [d.workItemId, d.purpose, d.commit, d.level, d.ok]), [['QA-1', 'candidate', 'abc', 'MACHINE_VERIFIED', true]]);
    assert.deepEqual(detail.leases.map((l: any) => [l.status, l.holder.id]), [['active', 'operator']]);
  });

  test('work items are listed newest first and filtered; one item comes with its chain and its outcome', async () => {
    await submit(pool, devEnvelope('DEV-1'), new Date(Date.now() - 2000));
    const claimed = (await claimNext(pool, { workerId: 'w-1', capabilities: ['provider:anthropic', 'git'], pools: ['dev'], ttlSeconds: 120, now: new Date() }))!;
    await completeItem(pool, 'DEV-1', claimed.lease.fencingToken, { status: 'completed', verdict: 'PASSED', details: { reasons: ['checks passed'], tests: '3/3 tests passed' } }, new Date());
    await submit(pool, approval('AP-1', { parent_id: 'DEV-1', note: 'Review passed.' }), new Date());

    assert.deepEqual((await json('/api/v1/work-items')).map((item: any) => item.id), ['AP-1', 'DEV-1']);
    assert.deepEqual((await json('/api/v1/work-items?status=queued')).map((item: any) => [item.id, item.kind]), [['AP-1', 'change']]);
    assert.deepEqual((await json('/api/v1/work-items?type=dev,qa&project=demo')).map((item: any) => item.id), ['DEV-1']);
    assert.deepEqual(await json('/api/v1/work-items?project=other'), []);
    assert.equal((await json('/api/v1/work-items?limit=1')).length, 1);

    const detail = await json('/api/v1/work-items/DEV-1');
    assert.equal(detail.verdict, 'PASSED');
    assert.deepEqual(detail.completion.reasons, ['checks passed']);
    assert.equal(detail.completion.tests, '3/3 tests passed');
    assert.deepEqual(detail.chain.map((step: any) => [step.id, step.status]), [['DEV-1', 'completed'], ['AP-1', 'queued']]);
    assert.deepEqual(detail.runs, []);
    assert.equal((await json('/api/v1/work-items/AP-1')).note, 'Review passed.');
    assert.equal(detail.envelope, undefined, 'the envelope stays inside');
  });

  test('the inbox says what kind of decision each approval is', async () => {
    const commit = git(project.repo, 'rev-parse', 'main');
    const subject = { repo: project.repo, branch: 'wp/X', base: commit, commit, diff_sha256: '0'.repeat(64) };
    await submit(pool, approval('AP-1', { subject }), new Date(Date.now() - 3000));
    await submit(pool, approval('AP-2', { approves: 'spec', change: 'add-discounts', plan: null }), new Date(Date.now() - 2000));
    const ticket = { id: 'TK-1', dir: path.join(project.dataDir, 'tickets', 'TK-1'), draft_sha256: 'f'.repeat(64), subject: 'Shop - QA: "rounding" fails', priority: 'normal', attachments: ['suite-output.txt'], tracker: { kind: 'redmine', url: 'https://tracker.example.com', project: 'shop', issueType: 1 }, key: 'k', tests: ['rounding'], test_keys: ['t'], qa_item: null };
    await submit(pool, approval('AP-3', { approves: 'ticket', ticket }), new Date(Date.now() - 1000));

    const body = await json('/api/v1/inbox');
    assert.deepEqual(body.approvals.map((a: any) => [a.id, a.kind]), [['AP-1', 'change'], ['AP-2', 'spec'], ['AP-3', 'ticket']]);
    assert.deepEqual(body.approvals[0].subject, { repo: project.repo, branch: 'wp/X', base: commit, commit });
    assert.equal(body.approvals[2].ticket.subject, 'Shop - QA: "rounding" fails');
    assert.equal(body.approvals[2].ticket.draft, path.join(project.dataDir, 'tickets', 'TK-1', 'draft.md'));
    assert.deepEqual(body.deployments, []);
  });

  test('workers come with their state, and events are read forward from a point', async () => {
    await registerWorker(pool, { workerId: 'w-1', host: 'here', pid: 7, capabilities: ['git', 'docker'], versions: { git: '2.55' } }, new Date());
    await registerWorker(pool, { workerId: 'w-old', host: 'here', pid: 8 }, new Date(Date.now() - 10 * 60_000));
    const body = await json('/api/v1/workers');
    assert.deepEqual(body.workers.map((w: any) => [w.workerId, w.state]).sort(), [['w-1', 'alive'], ['w-old', 'silent']]);

    const latest = await json('/api/v1/events?limit=2');
    assert.equal(latest.length, 2);
    assert.ok(latest[0].seq < latest[1].seq, 'in order');
    await submit(pool, devEnvelope('DEV-9'), new Date());
    const since = await json(`/api/v1/events?after=${latest[1].seq}`);
    assert.deepEqual(since.map((event: any) => [event.type, event.workItemId]), [['work_item.submitted', 'DEV-9']]);
    assert.deepEqual(since[0].actor, { kind: 'system', id: 'harness' });
  });
});

describe('what a person does through the API', () => {
  const post = (route: string, body: unknown, headers: Record<string, string> = { authorization: `Bearer ${TOKEN}`, 'content-type': 'application/json' }) =>
    fetch(`${base}${route}`, { method: 'POST', headers, body: typeof body === 'string' ? body : JSON.stringify(body) });

  function changeOnBranch(branch: string) {
    const baseSha = git(project.repo, 'rev-parse', 'main');
    git(project.repo, 'checkout', '-q', '-b', branch);
    fs.appendFileSync(path.join(project.repo, 'src', 'money.js'), '\n// change\n');
    git(project.repo, 'commit', '-q', '-am', 'change');
    const commit = git(project.repo, 'rev-parse', 'HEAD');
    git(project.repo, 'checkout', '-q', 'main');
    return { repo: project.repo, branch, base: baseSha, commit, diff_sha256: sha256(diffText(project.repo, baseSha, commit)) };
  }

  test('approving records the decision in the person\'s name, as done from the web, and hands back the merge to run', async () => {
    const subject = changeOnBranch('wp/A');
    await submit(pool, approval('AP-1', { subject }), new Date());
    const response = await post('/api/v1/approvals/AP-1/approve', { note: 'looks good' });
    assert.equal(response.status, 200);
    const body = (await response.json()) as any;
    assert.equal(body.decision, 'approved');
    assert.match(body.mergeCommand, /merge --no-ff wp\/A$/);
    assert.equal(body.push, null);
    assert.equal(git(project.repo, 'rev-parse', 'main'), subject.base, 'the harness never merges');
    const { rows } = await pool.query('SELECT decision, decided_by, note FROM approvals');
    assert.deepEqual(rows, [{ decision: 'approved', decided_by: 'owner (web)', note: 'looks good' }]);
    assert.equal((await post('/api/v1/approvals/AP-1/approve', {})).status, 409, 'it is not waiting any more');
  });

  test('the rules of an approval are the same as on the command line', async () => {
    const subject = changeOnBranch('wp/B');
    await submit(pool, approval('AP-1', { subject }), new Date());
    const noNote = await post('/api/v1/approvals/AP-1/reject', {});
    assert.equal(noNote.status, 400);
    assert.match(((await noNote.json()) as any).error, /needs a note/);

    git(project.repo, 'checkout', '-q', 'wp/B');
    fs.appendFileSync(path.join(project.repo, 'src', 'money.js'), '// sneaked in\n');
    git(project.repo, 'commit', '-q', '-am', 'later change');
    git(project.repo, 'checkout', '-q', 'main');
    const stale = await post('/api/v1/approvals/AP-1/approve', {});
    assert.equal(stale.status, 409, 'the branch moved after the review');
    assert.match(((await stale.json()) as any).error, /moved from/);
    assert.equal((await pool.query('SELECT count(*)::int AS n FROM approvals')).rows[0].n, 0);

    const rejected = await post('/api/v1/approvals/AP-1/reject', { note: 'not what we want' });
    assert.equal(((await rejected.json()) as any).decision, 'rejected');
    assert.equal((await post('/api/v1/approvals/DEV-nope/approve', {})).status, 422);
  });

  test('an entry for the knowledge base is read as it is now and, once approved, written as it was read', async () => {
    const recordDir = path.join(project.dir, 'kb', 'changes');
    const target = { kind: 'files' as const, where: recordDir.replace(/\\/g, '/'), tool: null };
    fs.mkdirSync(path.join(project.dir, 'kb'), { recursive: true });
    await upsertProject(pool, 'demo', { ...project.profile, knowledge: { kind: 'files', dir: path.join(project.dir, 'kb'), recordDir } }, new Date());
    const folder = writeDraftFolder(path.join(project.dataDir, 'knowledge', 'KE-1'), { kind: 'files', filename: '2026-12-29-round-totals.md', text: '# Round totals to cents\n\nWhat was done.\n' }, target);
    const knowledge = { id: 'KE-1', dir: folder.dir, draft_sha256: folder.hash, title: 'Round totals to cents', target, filename: '2026-12-29-round-totals.md', key: 'k1', source: 'AP-0' };
    await submit(pool, approval('AP-K', { goal: 'Register in the knowledge base: Round totals to cents', approves: 'knowledge', knowledge, note: 'Read the draft.' }), new Date());

    const [waiting] = (await json('/api/v1/inbox')).approvals;
    assert.equal(waiting.kind, 'knowledge');
    assert.deepEqual(waiting.knowledge, { id: 'KE-1', title: 'Round totals to cents', draft: folder.file, draftSha256: folder.hash, target, source: 'AP-0' });
    assert.deepEqual((await json('/api/v1/projects/demo')).knowledge, { kind: 'files', where: path.join(project.dir, 'kb'), records: target });

    const draft = await json('/api/v1/approvals/AP-K/draft');
    assert.deepEqual([draft.kind, draft.subject, draft.description, draft.stale, draft.currentSha256], ['knowledge', 'Round totals to cents', '# Round totals to cents\n\nWhat was done.\n', null, folder.hash]);
    assert.deepEqual(draft.target, target);

    fs.writeFileSync(folder.file, '# Round totals to cents\n\nEdited after it was proposed.\n');
    const edited = await json('/api/v1/approvals/AP-K/draft');
    assert.match(edited.stale, /the draft changed after it was proposed/);
    assert.equal(edited.description, '# Round totals to cents\n\nEdited after it was proposed.\n', 'the person reads what is there now');
    const refused = await post('/api/v1/approvals/AP-K/approve', {});
    assert.equal(refused.status, 409);
    assert.ok(!fs.existsSync(recordDir), 'an edited draft is not what was proposed: nothing is written');

    fs.writeFileSync(folder.file, '# Round totals to cents\n\nWhat was done.\n');
    const approved = await post('/api/v1/approvals/AP-K/approve', { note: 'read' });
    assert.equal(approved.status, 200);
    const body = (await approved.json()) as any;
    assert.deepEqual([body.decision, body.entry.created, body.mergeCommand, body.issue], ['approved', true, null, null]);
    assert.equal(fs.readFileSync(path.join(recordDir, '2026-12-29-round-totals.md'), 'utf8'), '# Round totals to cents\n\nWhat was done.\n');
    assert.deepEqual((await pool.query('SELECT decided_by FROM approvals')).rows, [{ decided_by: 'owner (web)' }]);
    assert.equal((await get('/api/v1/approvals/AP-1/draft')).status, 404, 'an approval that does not exist has no draft');
  });

  test('an action is refused without the token, from another site, or when it is not sent as JSON', async () => {
    await submit(pool, approval('AP-1'), new Date());
    assert.equal((await post('/api/v1/approvals/AP-1/approve', {}, { 'content-type': 'application/json' })).status, 401);
    assert.equal((await post('/api/v1/approvals/AP-1/approve', {}, { authorization: `Bearer ${TOKEN}`, 'content-type': 'application/json', origin: 'https://evil.example.com' })).status, 403);
    assert.equal((await post('/api/v1/approvals/AP-1/approve', 'note=ok', { authorization: `Bearer ${TOKEN}`, 'content-type': 'application/x-www-form-urlencoded' })).status, 415, 'what a form on another page could send');
    assert.equal((await post('/api/v1/approvals/AP-1/approve', '{ not json')).status, 400);
    assert.equal((await post('/api/v1/approvals/AP-1/approve', '[1, 2]')).status, 400);
    assert.equal((await post('/api/v1/approvals/AP-1/approve', { note: 'x'.repeat(300 * 1024) })).status, 413);
    assert.equal((await post('/api/v1/approvals/AP-1/merge', {})).status, 405, 'not something the harness does');
    assert.deepEqual((await inbox(pool)).map((item) => item.id), ['AP-1'], 'nothing was decided');
  });

  test('work is queued as from the command line: a change for an agent, or QA of a branch', async () => {
    const dev = await post('/api/v1/work-items', { type: 'dev', project: 'demo', goal: 'Round totals to cents', risk: 'R0', deny: ['src/legacy/**'], kb: ' money cents ' });
    assert.equal(dev.status, 200);
    const queued = (await dev.json()) as any;
    const item = (await getWorkItem(pool, queued.id))!;
    assert.equal(item.envelope.knowledge_query, 'money cents', 'the words to search the knowledge base for travel with the item');
    assert.deepEqual([item.type, item.risk, item.envelope.goal, item.envelope.scope.deny], ['dev', 'R0', 'Round totals to cents', ['test/**', 'src/legacy/**']]);
    const { rows } = await pool.query("SELECT actor_id FROM events WHERE work_item_id = $1 AND type = 'work_item.submitted'", [queued.id]);
    assert.equal(rows[0].actor_id, 'owner (web)');

    changeOnBranch('wp/Q');
    const qa = (await (await post('/api/v1/work-items', { type: 'qa', project: 'demo', branch: 'wp/Q', goal: 'Totals are rounded' })).json()) as any;
    assert.equal(qa.created, true);
    assert.equal((await getWorkItem(pool, qa.id))?.type, 'qa');

    for (const [body, expected] of [[{ type: 'dev', project: 'demo' }, /needs a project and a goal/], [{ type: 'qa', project: 'demo', goal: 'g' }, /needs a project, a branch/], [{ type: 'qa', project: 'demo', branch: 'nope', goal: 'g' }, /does not exist/], [{ type: 'deploy', project: 'demo', goal: 'g' }, /type is "dev"/], [{ type: 'dev', project: 'demo', goal: 'g', risk: 'R9' }, /R0, R1, R2 or R3/]] as const) {
      const refused = await post('/api/v1/work-items', body);
      assert.equal(refused.status, 400, JSON.stringify(body));
      assert.match(((await refused.json()) as any).error, expected);
    }
    assert.equal((await post('/api/v1/work-items', { type: 'dev', project: 'unknown', goal: 'g' })).status, 422);
  });

  test('work is queued under a class, an open item is moved to another, and the times of its stages are read', async () => {
    const queued = (await (await post('/api/v1/work-items', { type: 'dev', project: 'demo', goal: 'Fix the total', class: 'hotfix' })).json()) as any;
    assert.deepEqual(queued.queueClass, { name: 'hotfix', priority: 'P0' });
    const plain = (await (await post('/api/v1/work-items', { type: 'dev', project: 'demo', goal: 'Tidy the helper' })).json()) as any;
    assert.deepEqual(plain.queueClass, { name: 'merge-request', priority: 'P1' });
    const unknown = await post('/api/v1/work-items', { type: 'dev', project: 'demo', goal: 'g', class: 'whenever' });
    assert.equal(unknown.status, 400);
    assert.match(((await unknown.json()) as any).error, /"whenever" is not a queue class of this project\. Its classes: hotfix \(P0\)/);

    const listed = (await json('/api/v1/work-items?type=dev')) as any[];
    assert.deepEqual(listed.map((item) => [item.id, item.priority, item.queueClass]).sort(), [[queued.id, 'P0', 'hotfix'], [plain.id, 'P1', 'merge-request']].sort());
    const demo = await json('/api/v1/projects/demo');
    assert.deepEqual([demo.queue.defaultClass, demo.queue.maxConcurrent, demo.queue.classes[0]], ['merge-request', null, { name: 'hotfix', priority: 'P0' }]);

    const moved = await post(`/api/v1/work-items/${plain.id}/prioritize`, { class: 'nightly' });
    assert.equal(moved.status, 200);
    assert.deepEqual(await moved.json(), { id: plain.id, queueClass: { name: 'nightly', priority: 'P3' }, changed: [plain.id] });
    assert.equal((await getWorkItem(pool, plain.id))?.priority, 3);
    assert.equal((await post(`/api/v1/work-items/${plain.id}/prioritize`, {})).status, 400);
    assert.equal((await post(`/api/v1/work-items/${plain.id}/prioritize`, { class: 'whenever' })).status, 400);
    assert.equal((await post('/api/v1/work-items/WI-nope/prioritize', { class: 'hotfix' })).status, 400);
    assert.equal((await post(`/api/v1/work-items/${plain.id}/other`, {})).status, 405);

    const claimed = (await claimNext(pool, { workerId: 'w1', capabilities: ['git', 'provider:anthropic'], pools: ['dev'], ttlSeconds: 60, now: new Date(Date.now() + 90_000) }))!;
    assert.equal(claimed.item.id, queued.id, 'the hotfix goes first');
    const detail = await json(`/api/v1/work-items/${queued.id}`);
    assert.deepEqual(detail.timings.map((timing: any) => [timing.stage, timing.attempt]), [['queue_wait', 1]]);
    assert.ok(detail.timings[0].seconds > 80, 'waited about a minute and a half');

    const times = await json('/api/v1/timings?days=7&project=demo');
    assert.equal(times.days, 7);
    assert.deepEqual(times.stages.map((row: any) => [row.projectId, row.itemType, row.stage, row.runs]), [['demo', 'dev', 'queue_wait', 1]]);
    assert.deepEqual((await json('/api/v1/timings?class=nightly')).stages, [], 'nothing was timed under that class');
    assert.equal((await json('/api/v1/timings?days=nonsense')).days, 30);
    assert.equal((await get('/api/v1/timings/extra')).status, 404);
  });

  test('a server started to show only takes no action, and says so to the screen', async () => {
    const shown = createApiServer({ db: pool, dataDir: project.dataDir, token: TOKEN, actor: { kind: 'human', id: 'owner (web)' }, readOnly: true, now: () => new Date() });
    await new Promise<void>((resolve) => shown.listen(0, '127.0.0.1', resolve));
    const at = `http://127.0.0.1:${(shown.address() as AddressInfo).port}`;
    try {
      await submit(pool, approval('AP-1'), new Date());
      const headers = { authorization: `Bearer ${TOKEN}`, 'content-type': 'application/json' };
      const refused = await fetch(`${at}/api/v1/approvals/AP-1/reject`, { method: 'POST', headers, body: JSON.stringify({ note: 'no' }) });
      assert.equal(refused.status, 403);
      assert.match(((await refused.json()) as any).error, /show only/);
      assert.equal((await fetch(`${at}/api/v1/work-items`, { method: 'POST', headers, body: JSON.stringify({ type: 'dev', project: 'demo', goal: 'g' }) })).status, 403);
      assert.equal(((await (await fetch(`${at}/api/v1/summary`, { headers })).json()) as any).canAct, false);
      assert.equal(((await (await fetch(`${at}/api/v1/inbox`, { headers })).json()) as any).approvals.length, 1, 'it still shows everything');
      assert.deepEqual((await inbox(pool)).map((item) => item.id), ['AP-1']);
    } finally {
      shown.closeAllConnections();
      await new Promise((resolve) => shown.close(resolve));
    }
    assert.equal((await json('/api/v1/summary')).canAct, true);
  });

  test('workers are asked to stop, and a deployment request that is not there is refused', async () => {
    await registerWorker(pool, { workerId: 'w-1', host: 'here', pid: 1 }, new Date());
    await registerWorker(pool, { workerId: 'w-2', host: 'here', pid: 2 }, new Date());
    assert.deepEqual((await (await post('/api/v1/workers/stop', { id: 'w-2' })).json()) as any, { asked: ['w-2'] });
    assert.deepEqual(((await (await post('/api/v1/workers/stop', {})).json()) as any).asked, ['w-1']);
    assert.ok((await post('/api/v1/deployments/WI-nope/claim', {})).status >= 400);
  });
});

describe('what a person reads before deciding', () => {
  test('the diff of a change, and whether it still is what was reviewed', async () => {
    const baseSha = git(project.repo, 'rev-parse', 'main');
    git(project.repo, 'checkout', '-q', '-b', 'wp/D');
    fs.appendFileSync(path.join(project.repo, 'src', 'money.js'), '\n// rounded\n');
    git(project.repo, 'commit', '-q', '-am', 'change');
    const commit = git(project.repo, 'rev-parse', 'HEAD');
    git(project.repo, 'checkout', '-q', 'main');
    await submit(pool, approval('AP-1', { subject: { repo: project.repo, branch: 'wp/D', base: baseSha, commit, diff_sha256: sha256(diffText(project.repo, baseSha, commit)) } }), new Date());

    const material = await json('/api/v1/approvals/AP-1/diff');
    assert.deepEqual([material.branch, material.commit, material.truncated, material.stale], ['wp/D', commit, false, null]);
    assert.ok(material.diff.includes('+// rounded'));

    git(project.repo, 'checkout', '-q', 'wp/D');
    fs.appendFileSync(path.join(project.repo, 'src', 'money.js'), '// later\n');
    git(project.repo, 'commit', '-q', '-am', 'later');
    git(project.repo, 'checkout', '-q', 'main');
    assert.match((await json('/api/v1/approvals/AP-1/diff')).stale, /moved from/, 'said before the person decides');
    assert.equal((await get('/api/v1/approvals/AP-1/draft')).status, 404, 'a change has no draft');
    assert.equal((await get('/api/v1/approvals/nope/diff')).status, 404);
  });

  test('the draft of a ticket as it reads now, and whether it changed since it was proposed', async () => {
    const dir = path.join(project.dataDir, 'tickets', 'TK-1');
    const folder = writeTicketFolder(dir, { subject: 'Shop - QA: "rounding" fails', priority: 'high', description: 'h2. Summary\nIt rounds down.' }, [{ filename: 'suite-output.txt', content: Buffer.from('1 failing') }]);
    const ticket = { id: 'TK-1', dir, draft_sha256: folder.hash, subject: folder.draft.subject, priority: 'high', attachments: ['suite-output.txt'], tracker: { kind: 'redmine', url: 'https://tracker.example.com', project: 'shop', issueType: 1 }, key: 'k', tests: ['rounding'], test_keys: ['t'], qa_item: null };
    await submit(pool, approval('AP-1', { approves: 'ticket', ticket }), new Date());

    const draft = await json('/api/v1/approvals/AP-1/draft');
    assert.deepEqual([draft.subject, draft.priority, draft.description, draft.stale], ['Shop - QA: "rounding" fails', 'high', 'h2. Summary\nIt rounds down.', null]);
    assert.deepEqual(draft.attachments, [{ name: 'suite-output.txt', sizeBytes: 9 }]);

    fs.appendFileSync(path.join(dir, 'draft.md'), '\nAnd it loses a cent.\n');
    const edited = await json('/api/v1/approvals/AP-1/draft');
    assert.match(edited.stale, /changed after it was proposed/);
    assert.ok(edited.description.endsWith('And it loses a cent.'), 'what would be sent is what is shown');
    assert.equal((await get('/api/v1/approvals/AP-1/diff')).status, 404, 'a ticket has no diff');
  });
});

describe('the screen', () => {
  const page = (route: string, init: RequestInit = {}) => fetch(`${base}${route}`, init);

  test('its files are served to this machine without a token, under a policy that allows nothing from elsewhere', async () => {
    const index = await page('/');
    assert.equal(index.status, 200);
    assert.match(index.headers.get('content-type') ?? '', /^text\/html/);
    assert.equal(index.headers.get('content-security-policy'), CONTENT_SECURITY_POLICY);
    assert.ok(CONTENT_SECURITY_POLICY.includes("default-src 'none'") && CONTENT_SECURITY_POLICY.includes("script-src 'self'") && CONTENT_SECURITY_POLICY.includes("frame-ancestors 'none'") && !CONTENT_SECURITY_POLICY.includes('unsafe'));
    assert.equal(index.headers.get('x-frame-options'), 'DENY');
    assert.equal(index.headers.get('cache-control'), 'no-store');
    for (const [route, type] of [['/assets/app.css', /^text\/css/], ['/assets/app.js', /^text\/javascript/], ['/assets/strings.js', /^text\/javascript/]] as const) {
      const asset = await page(route);
      assert.equal(asset.status, 200, route);
      assert.match(asset.headers.get('content-type') ?? '', type);
      assert.equal(asset.headers.get('x-content-type-options'), 'nosniff');
    }
  });

  test('nothing else on disk is reachable, and only by GET from this machine', async () => {
    for (const route of ['/assets/../package.json', '/assets/%2e%2e/package.json', '/package.json', '/assets/app.js.map', '/index.html', '/web/index.html', '/assets/']) {
      assert.equal((await page(route)).status, 404, route);
    }
    assert.equal((await page('/', { method: 'POST' })).status, 405);
    assert.equal(refusal({ method: 'GET', headers: { host: 'harness.example.com', authorization: `Bearer ${TOKEN}` } }, port, TOKEN)?.status, 403);
  });

  test('the page keeps to that policy: no inline script or style, and every word in both languages', async () => {
    const html = fs.readFileSync(path.join(REPO_ROOT, 'web', 'index.html'), 'utf8');
    assert.ok(!/<script(?![^>]*\ssrc=)[^>]*>/i.test(html), 'every script comes from a file');
    assert.ok(!/<style[\s>]/i.test(html) && !/\sstyle=/i.test(html), 'no inline style');
    assert.ok(!/\son[a-z]+=/i.test(html), 'no inline event handler');
    const js = fs.readFileSync(path.join(REPO_ROOT, 'web', 'app.js'), 'utf8');
    assert.ok(!/\.innerHTML|\.outerHTML|insertAdjacentHTML|document\.write|\beval\(|new Function\(/.test(js), 'text written by agents and suites is never parsed as markup');
    assert.ok(!/\.style\.|setAttribute\('style'/.test(js), 'no style set from script');
    assert.equal([...js.matchAll(/\.replaceChildren\(/g)].length, 1, 'children are replaced through fill(), which takes lists: the DOM call prints a list as text');
    const css = fs.readFileSync(path.join(REPO_ROOT, 'web', 'app.css'), 'utf8');
    assert.match(css, /\[hidden\]\s*\{\s*display:\s*none\s*!important;?\s*\}/, 'a class that sets a layout must not show what is hidden: the sign-in form, an empty count');
    assert.ok(!/@import|url\(\s*['"]?https?:/i.test(css), 'the styles load nothing from elsewhere');

    const { STRINGS } = (await import(pathToFileURL(path.join(REPO_ROOT, 'web', 'strings.js')).href)) as { STRINGS: Record<string, Record<string, string>> };
    assert.deepEqual(Object.keys(STRINGS.es!).sort(), Object.keys(STRINGS.en!).sort(), 'the same words in both languages');
    const used = new Set([...js.matchAll(/\bt\(\s*'([^']+)'/g)].map((match) => match[1]!));
    for (const match of html.matchAll(/data-i18n="([^"]+)"/g)) used.add(match[1]!);
    // The words the screen asks for by a name it builds: one per status, kind, worker state and report.
    for (const status of ['queued', 'leased', 'running', 'waiting_dependency', 'awaiting_approval', 'blocked', 'retry_scheduled', 'completed', 'failed', 'cancelled', 'superseded', 'dead_letter']) used.add(`status.${status}`);
    for (const kind of ['change', 'spec', 'suite', 'delivery', 'ticket', 'knowledge']) used.add(`kind.${kind}`);
    for (const state of ['alive', 'stopping', 'stopped', 'silent']) used.add(`state.${state}`);
    for (const verb of ['done', 'failed', 'cancel']) used.add(`deploy.says.${verb}`);
    for (const stage of STAGES) used.add(`stage.${stage}`);
    const missing = [...used].filter((key) => !(key in STRINGS.en!));
    assert.deepEqual(missing, [], 'every word the screen asks for exists');
    for (const key of Object.keys(STRINGS.en!)) {
      const placeholders = (text: string) => [...text.matchAll(/\{(\w+)\}/g)].map((match) => match[1]).sort().join(',');
      assert.equal(placeholders(STRINGS.es![key]!), placeholders(STRINGS.en![key]!), `${key} takes the same values in both languages`);
    }
  });
});

test('the token of an installation is created once, next to the env file, and read back', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'harness-api-token-'));
  try {
    const first = apiToken(path.join(dir, 'harness.env'));
    assert.equal(first.created, true);
    assert.equal(first.file, path.join(dir, 'api-token'));
    assert.match(first.token, /^[0-9a-f]{64}$/);
    assert.deepEqual(apiToken(path.join(dir, 'harness.env')), { token: first.token, file: first.file, created: false });
    fs.writeFileSync(first.file, 'short\n');
    assert.equal(apiToken(path.join(dir, 'harness.env')).created, true, 'a token too short to be one is replaced');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// The harness's own HTTP API (WP-ADR-047): what it refuses before reading anything, and what it
// answers, over a real socket on the loopback interface.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import type http from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { after, afterEach, before, beforeEach, describe, test } from 'node:test';
import { apiToken, createApiServer, refusal } from '../src/api/server.ts';
import type { Pool } from '../src/db/pool.ts';
import { git } from '../src/git.ts';
import { acquireLease } from '../src/leases.ts';
import { setResourceStatus, upsertResource } from '../src/qa/resources.ts';
import { completeItem, claimNext, submit, type WorkItemEnvelope } from '../src/queue.ts';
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
  server = createApiServer({ db: pool, dataDir: project.dataDir, token: TOKEN, now: () => new Date() });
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
    assert.deepEqual(request({}, 'POST'), { status: 405, error: 'Only GET is supported.', allow: 'GET' });
  });

  test('over the wire: another method is 405, an unknown address 404, and nothing is cached or shared', async () => {
    const posted = await fetch(`${base}/api/v1/summary`, { method: 'POST', headers: { authorization: `Bearer ${TOKEN}` } });
    assert.equal(posted.status, 405);
    assert.equal(posted.headers.get('allow'), 'GET');
    for (const route of ['/', '/api/v1/nothing', '/api/v1/summary/extra', '/api/v1/work-items/WI-nope', '/api/v1/environments/qa-nope', '/api/v1/projects/nope']) {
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

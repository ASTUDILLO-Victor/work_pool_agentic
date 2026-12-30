// Product bugs in the team's tracker (WP-ADR-031): the Redmine adapter against a fake server, the
// draft bound to its hash, the drafts a QA run proposes and the approval that creates the ticket.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import type { AddressInfo } from 'node:net';
import { after, afterEach, before, beforeEach, describe, test } from 'node:test';
import { decideApproval, inbox, StaleApprovalError } from '../src/approvals.ts';
import type { Pool } from '../src/db/pool.ts';
import { verifyChain } from '../src/events.ts';
import { git } from '../src/git.ts';
import { ticketOf, type Subject } from '../src/handlers/followups.ts';
import { handleQa } from '../src/handlers/qa.ts';
import { initPilot } from '../src/pilot.ts';
import { requireProject, upsertProject } from '../src/projects.ts';
import type { ResultEnvelope } from '../src/provider/envelope.ts';
import { FakeProvider, VALID_ENVELOPE } from '../src/provider/fake.ts';
import type { DeployAdapter, DeployResult, FailedTest, SuiteAdapter, SuiteResult, Verification } from '../src/qa/adapters.ts';
import { upsertResource } from '../src/qa/resources.ts';
import { claimNext, getWorkItem, listItems, submit, type WorkItem, type WorkItemEnvelope } from '../src/queue.ts';
import { findSecretCopies } from '../src/secrets.ts';
import { issueOfApproval, proposeAgain, proposeFromFile, proposeFromQaItem } from '../src/tickets.ts';
import { DRAFT_FILE, draftFromQaFailures, draftHash, parseDraft, readTicketFolder, readTicketTemplate, renderDraft, ticketTemplateProblems, writeTicketFolder } from '../src/tracker/draft.ts';
import { RedmineAdapter } from '../src/tracker/redmine.ts';
import { renderTemplate } from '../src/tracker/template.ts';
import { TrackerError, type TrackerProfile } from '../src/tracker/types.ts';
import { openTestPool, resetTables } from './helpers/db.ts';
import { context, makeProject, type TestProject } from './helpers/project.ts';

const API_KEY = 'fakeRedmineKeyForTests0123456789abcdef01';
/** The template a profile shipped with the harness declares: a team's own, in Spanish. */
const SPANISH_TEMPLATE = 'profiles/mv3-inventario/ticket.es.textile';
const SPANISH = readTicketTemplate(SPANISH_TEMPLATE);

interface FakeIssue {
  id: number;
  subject: string;
  description: string;
  project_id: number;
  tracker_id: number;
  priority_id: number;
  closed: boolean;
  uploads: Array<{ filename: string; content: string }>;
}

/** A Redmine that keeps what it is sent: enough of the REST API for the adapter, nothing else. */
class FakeRedmine {
  readonly issues: FakeIssue[] = [];
  readonly requests: Array<{ method: string; url: string; key: string | undefined }> = [];
  redirect = false;
  private readonly uploads = new Map<string, string>();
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

  reset(): void {
    this.issues.length = 0;
    this.requests.length = 0;
    this.uploads.clear();
    this.redirect = false;
  }

  get writes(): number {
    return this.requests.filter((request) => request.method !== 'GET').length;
  }

  private handle(request: http.IncomingMessage, response: http.ServerResponse): void {
    const chunks: Buffer[] = [];
    request.on('data', (chunk: Buffer) => chunks.push(chunk));
    request.on('end', () => {
      const body = Buffer.concat(chunks);
      const key = request.headers['x-redmine-api-key'] as string | undefined;
      this.requests.push({ method: request.method ?? '', url: request.url ?? '', key });
      const send = (status: number, json?: unknown, headers: Record<string, string> = {}) => {
        response.writeHead(status, { 'content-type': 'application/json', ...headers });
        response.end(json === undefined ? '' : JSON.stringify(json));
      };
      if (this.redirect) return send(302, undefined, { location: 'http://127.0.0.1:1/elsewhere' });
      if (key !== API_KEY) return send(401);
      const url = new URL(request.url ?? '/', this.url);
      const view = (issue: FakeIssue) => ({ id: issue.id, subject: issue.subject, status: { id: issue.closed ? 5 : 1, name: issue.closed ? 'Cerrada' : 'Nueva', is_closed: issue.closed } });
      if (request.method === 'GET' && url.pathname === '/users/current.json') return send(200, { user: { id: 7, login: 'qa-bot' } });
      const project = /^\/projects\/([^/]+)(\/issues)?\.json$/.exec(url.pathname);
      if (request.method === 'GET' && project) {
        if (project[1] !== 'erp-desarrollo' && project[1] !== '36') return send(404);
        if (!project[2]) return send(200, { project: { id: 36, identifier: 'erp-desarrollo', name: 'ERP - DESARROLLO', trackers: [{ id: 1, name: 'Errores' }, { id: 2, name: 'Tareas' }] } });
        const wanted = (url.searchParams.get('subject') ?? '').replace(/^~/, '').toLowerCase();
        const found = this.issues.filter((issue) => issue.subject.toLowerCase().includes(wanted));
        return send(200, { issues: found.map(view), total_count: found.length });
      }
      const single = /^\/issues\/(\d+)\.json$/.exec(url.pathname);
      if (request.method === 'GET' && single) {
        const issue = this.issues.find((entry) => entry.id === Number(single[1]));
        return issue ? send(200, { issue: view(issue) }) : send(404);
      }
      if (request.method === 'POST' && url.pathname === '/uploads.json') {
        if (request.headers['content-type'] !== 'application/octet-stream') return send(406);
        const token = `${this.uploads.size + 1}.token`;
        this.uploads.set(token, body.toString('utf8'));
        return send(201, { upload: { token } });
      }
      if (request.method === 'POST' && url.pathname === '/issues.json') {
        const sent = (JSON.parse(body.toString('utf8')) as { issue: Record<string, unknown> }).issue;
        if (!String(sent.subject ?? '').trim()) return send(422, { errors: ['Asunto no puede estar en blanco'] });
        const uploads = ((sent.uploads as Array<{ token: string; filename: string }> | undefined) ?? []).map((upload) => ({ filename: upload.filename, content: this.uploads.get(upload.token) ?? '' }));
        const issue: FakeIssue = { id: 27600 + this.issues.length, subject: String(sent.subject), description: String(sent.description), project_id: Number(sent.project_id), tracker_id: Number(sent.tracker_id), priority_id: Number(sent.priority_id), closed: false, uploads };
        this.issues.push(issue);
        return send(201, { issue: view(issue) });
      }
      return send(404);
    });
  }
}

const redmine = new FakeRedmine();
let keyDir: string;
const profile = (overrides: Partial<TrackerProfile> = {}): TrackerProfile => ({ kind: 'redmine', url: redmine.url, project: 'erp-desarrollo', issueType: 1, module: 'Inventario', ...overrides });

before(async () => {
  await redmine.start();
  keyDir = fs.mkdtempSync(path.join(os.tmpdir(), 'harness-redmine-'));
  fs.writeFileSync(path.join(keyDir, 'key.txt'), `${API_KEY}\r\n`);
  // The key of this machine is never used here: the tests talk to the fake server with a fake key.
  process.env.HARNESS_REDMINE_KEY_FILE = path.join(keyDir, 'key.txt');
});
after(async () => {
  delete process.env.HARNESS_REDMINE_KEY_FILE;
  fs.rmSync(keyDir, { recursive: true, force: true });
  await redmine.stop();
});

describe('the Redmine adapter', () => {
  beforeEach(() => redmine.reset());
  const adapter = (overrides: Partial<TrackerProfile> = {}, key = API_KEY) => new RedmineAdapter(profile(overrides), key, 5_000);

  test('creating an issue uploads the attachments first and sends the draft with the ids of the profile', async () => {
    const issue = await adapter().create(
      { subject: 'Inventario - QA: falla "placas"', priority: 'high', description: 'h2. Resumen\nNo valida las placas.' },
      [{ filename: 'suite-output.txt', content: Buffer.from('1 failing') }],
    );
    assert.deepEqual(issue, { id: '27600', url: `${redmine.url}/issues/27600`, subject: 'Inventario - QA: falla "placas"', status: 'Nueva', closed: false });
    assert.deepEqual(redmine.issues[0], {
      id: 27600, subject: 'Inventario - QA: falla "placas"', description: 'h2. Resumen\nNo valida las placas.', project_id: 36, tracker_id: 1, priority_id: 3, closed: false,
      uploads: [{ filename: 'suite-output.txt', content: '1 failing' }],
    });
    assert.ok(redmine.requests.every((request) => request.key === API_KEY && !request.url.includes(API_KEY)), 'the key travels in the header, never in a URL');
  });

  test('a profile can map its own priority ids', async () => {
    await adapter({ priorities: { urgent: 40 } }).create({ subject: 's', priority: 'urgent', description: 'd' }, []);
    assert.equal(redmine.issues[0]!.priority_id, 40);
  });

  test('search asks the project for subjects that contain the text, open or closed', async () => {
    await adapter().create({ subject: 'Inventario - QA: falla "placas"', priority: 'normal', description: 'd' }, []);
    await adapter().create({ subject: 'Inventario - Otra cosa', priority: 'normal', description: 'd' }, []);
    redmine.issues[0]!.closed = true;
    const found = await adapter().search('falla "placas"');
    assert.deepEqual(found.map((issue) => [issue.id, issue.status, issue.closed]), [['27600', 'Cerrada', true]]);
    const sent = new URL(redmine.requests.at(-1)!.url, redmine.url);
    assert.equal(sent.pathname, '/projects/erp-desarrollo/issues.json');
    assert.equal(sent.searchParams.get('status_id'), '*');
    assert.equal(sent.searchParams.get('subject'), '~falla "placas"');
  });

  test('the status of an issue the tracker does not have is null', async () => {
    assert.equal(await adapter().status('1'), null);
    await assert.rejects(adapter().status('abc'), /is a number/);
  });

  test('probe reads who the key belongs to, the project and the issue type, and writes nothing', async () => {
    assert.deepEqual(await adapter().probe(), { user: 'qa-bot', project: { id: '36', name: 'ERP - DESARROLLO' }, issueType: 'Errores' });
    assert.equal((await adapter({ issueType: 9 }).probe()).issueType, null);
    assert.equal(redmine.writes, 0);
  });

  test('a refused request explains why and never shows the key', async () => {
    const wrong = 'anotherKeyThatTheServerRejects00000000000';
    await assert.rejects(adapter({}, wrong).probe(), (error: Error) => error instanceof TrackerError && /HTTP 401/.test(error.message) && /API key was not accepted/.test(error.message) && !error.message.includes(wrong));
    await assert.rejects(adapter().create({ subject: ' ', priority: 'normal', description: 'd' }, []), /HTTP 422.*Asunto no puede estar en blanco/);
    await assert.rejects(adapter({ project: 'no-such-project' }).search('x'), /HTTP 404/);
  });

  test('a redirect is not followed: the key would travel with it', async () => {
    redmine.redirect = true;
    await assert.rejects(adapter().probe(), /redirected the request/);
    assert.equal(redmine.requests.length, 1);
  });

  test('plain http is accepted only for a loopback address', () => {
    assert.throws(() => new RedmineAdapter(profile({ url: 'http://redmine.example.com' }), API_KEY), /must be https/);
    assert.throws(() => new RedmineAdapter(profile({ url: 'not a url' }), API_KEY), /not a URL/);
    assert.doesNotThrow(() => new RedmineAdapter(profile({ url: 'https://redmine.example.com/' }), API_KEY));
    assert.throws(() => new RedmineAdapter(profile(), '  '), /empty/);
  });
});

describe('the draft of a ticket', () => {
  let dir: string;
  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'harness-draft-'));
  });
  afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));
  const draft = { subject: 'Inventario - QA: falla "placas"', priority: 'normal' as const, description: 'h2. Resumen\nNo valida las placas.\n\nh2. Ambiente\n* QA' };

  test('is a file with the subject, the priority and the description, read back as written', () => {
    assert.deepEqual(parseDraft(renderDraft(draft)), draft);
    assert.equal(parseDraft('Subject: s\n\nbody').priority, 'normal', 'the priority defaults to normal');
  });

  test('a draft the tracker would refuse is refused before anything is sent', () => {
    assert.throws(() => parseDraft('Priority: normal\n\nbody'), /need "Subject: <text>"/);
    assert.throws(() => parseDraft('Subject: s\nPriority: critical\n\nbody'), /"Priority:" is one of low, normal, high, urgent, immediate/);
    assert.throws(() => parseDraft('Subject: s\nPriority: low\n'), /description.*is empty/);
    assert.throws(() => parseDraft(`Subject: ${'x'.repeat(256)}\n\nbody`), /256 characters/);
  });

  test('its hash covers the text and every attachment, and ignores what an editor does to line endings', () => {
    const folder = writeTicketFolder(dir, draft, [{ filename: 'suite-output.txt', content: Buffer.from('1 failing') }]);
    assert.equal(folder.hash, draftHash(draft, folder.attachments));
    const file = path.join(dir, DRAFT_FILE);
    fs.writeFileSync(file, `${fs.readFileSync(file, 'utf8').replace(/\n/g, '\r\n')}\r\n\r\n`);
    assert.equal(readTicketFolder(dir).hash, folder.hash, 'CRLF and a trailing blank line are the same text');

    fs.writeFileSync(file, fs.readFileSync(file, 'utf8').replace('No valida', 'No siempre valida'));
    const edited = readTicketFolder(dir).hash;
    assert.notEqual(edited, folder.hash);
    fs.writeFileSync(path.join(dir, 'attachments', 'suite-output.txt'), '2 failing');
    assert.notEqual(readTicketFolder(dir).hash, edited);
    fs.rmSync(path.join(dir, 'attachments', 'suite-output.txt'));
    assert.deepEqual(readTicketFolder(dir).attachments, []);
  });

  test('a QA failure is drafted with the sections of the project template and only what was verified', () => {
    const written = draftFromQaFailures({
      module: 'Inventario', failures: [{ test: 'No permite editar un vehículo con las placas de otro', message: "Expected 'Ya existe registro con el nombre ABC-123', got 'OK'", leadReason: 'existsByPlaca ignores codEmpresa (vehiculo.service.ts:88)' }], qaItem: 'WI-1', commit: 'a'.repeat(40), branch: 'development', level: 'MACHINE_VERIFIED',
      resourceId: 'qa-mv3-inventario', suiteKind: 'k0lmena', suiteRef: 'b'.repeat(40), evidenceManifestSha256: 'c'.repeat(64), attachments: ['suite-output.txt'], at: new Date('2026-12-28T15:04:00Z'),
    }, SPANISH);
    assert.equal(written.subject, 'Inventario - QA: falla «No permite editar un vehículo con las placas de otro»');
    assert.equal(written.priority, 'normal');
    for (const heading of ['Resumen', 'Ambiente', 'Precondiciones y datos', 'Pasos para reproducir', 'Resultado actual', 'Resultado esperado', 'Evidencia', 'Análisis', 'Información faltante']) {
      assert.ok(written.description.includes(`h2. ${heading}`), heading);
    }
    assert.ok(written.description.includes("Expected 'Ya existe registro con el nombre ABC-123', got 'OK'"));
    assert.ok(written.description.includes('* Clase de fallo: Error del ERP'));
    assert.ok(written.description.includes('* Hipótesis (clasificación del Lead de QA, un agente; no confirmada por una persona):\n** existsByPlaca ignores codEmpresa (vehiculo.service.ts:88)'));
    assert.ok(!written.description.includes('FI-03'), 'one failure: nothing to split');
    assert.ok(written.description.includes('2026-12-28 15:04 UTC') && written.description.includes('* Adjunto: suite-output.txt') && written.description.includes('manifiesto cccccccccccc'));
    assert.deepEqual(parseDraft(renderDraft(written)), written);
  });

  test('several failures of one run go in one draft, which asks the person whether they share a cause', () => {
    const facts = { qaItem: 'WI-1', commit: 'a'.repeat(40), branch: 'main', level: 'MACHINE_VERIFIED', resourceId: 'qa-demo', suiteKind: 'node-test', suiteRef: 'b'.repeat(40), evidenceManifestSha256: null, attachments: [], at: new Date('2026-12-28T15:04:00Z') };
    const written = draftFromQaFailures({
      ...facts, module: 'Demo',
      failures: [
        { test: '"--Ya--" becomes "ya"', message: "'-ya-' !== 'ya'", leadReason: 'slugify no longer trims the edges (src/slugify.js:10)' },
        { test: '"Año 2026" becomes "ano-2026"', message: "'ano-2026-' !== 'ano-2026'", leadReason: null },
      ],
    }, SPANISH);
    assert.equal(written.subject, 'Demo - QA: fallan 2 pruebas («"--Ya--" becomes "ya"» y 1 más)');
    assert.ok(written.description.includes('2 pruebas de QA fallan sobre el commit aaaaaaaaaaaa de la rama main.'));
    assert.ok(written.description.includes("* «\"--Ya--\" becomes \"ya\"»\n<pre>\n'-ya-' !== 'ya'\n</pre>\n* «\"Año 2026\" becomes \"ano-2026\"»\n<pre>\n'ano-2026-' !== 'ano-2026'\n</pre>"));
    assert.ok(written.description.includes('** «"--Ya--" becomes "ya"»: slugify no longer trims the edges (src/slugify.js:10)'));
    assert.ok(written.description.includes('* FI-03: si las 2 fallas tienen una misma causa; si son defectos distintos, van en tickets separados.'));

    const many = draftFromQaFailures({ ...facts, module: 'Demo', failures: Array.from({ length: 23 }, (_, index) => ({ test: `case ${index + 1}`, message: 'boom', leadReason: null })) }, SPANISH);
    assert.ok(many.description.includes('23 pruebas de QA fallan') && many.description.includes('* «case 20»') && !many.description.includes('* «case 21»'));
    assert.ok(many.description.includes('* y 3 prueba(s) más, en la salida adjunta de la suite.') && many.description.includes('* Hipótesis: ninguna; ningún agente clasificó la causa'));
    assert.throws(() => draftFromQaFailures({ ...facts, module: 'Demo', failures: [] }, SPANISH), /at least one failed test/);
  });

  test('without a template of its own, a project gets the one shipped with the harness, in English', () => {
    const facts = { module: 'Shop', qaItem: 'WI-1', commit: 'a'.repeat(40), branch: 'main', level: 'MACHINE_VERIFIED', resourceId: 'qa-shop', suiteKind: 'node-test', suiteRef: 'b'.repeat(40), evidenceManifestSha256: 'c'.repeat(64), attachments: ['suite-output.txt'], at: new Date('2026-12-28T15:04:00Z') };
    const template = readTicketTemplate(undefined);
    assert.deepEqual(ticketTemplateProblems(template), []);

    const one = draftFromQaFailures({ ...facts, failures: [{ test: 'totals are rounded', message: 'expected 11.5, got 11.49', leadReason: 'withTax rounds down (src/price.js:3)' }] }, template);
    assert.equal(one.subject, 'Shop - QA: "totals are rounded" fails');
    assert.ok(one.description.includes('The QA test "totals are rounded" fails on commit aaaaaaaaaaaa of branch main.'));
    assert.ok(one.description.includes('h2. Actual result\n<pre>\nexpected 11.5, got 11.49\n</pre>'));
    assert.ok(one.description.includes('* Hypothesis (classification by the QA Lead, an agent; not confirmed by a person):\n** withTax rounds down (src/price.js:3)'));
    assert.ok(one.description.includes('* Attached: suite-output.txt') && one.description.includes('manifest cccccccccccc'));
    assert.ok(!one.description.includes('{{'), 'nothing of the template syntax is left');

    const two = draftFromQaFailures({ ...facts, evidenceManifestSha256: null, attachments: [], failures: [{ test: 'a', message: 'x', leadReason: null }, { test: 'b', message: 'y', leadReason: null }] }, template);
    assert.equal(two.subject, 'Shop - QA: 2 tests fail ("a" and 1 more)');
    assert.ok(two.description.includes('* "a"\n<pre>\nx\n</pre>\n* "b"\n<pre>\ny\n</pre>'));
    assert.ok(two.description.includes('* Hypothesis: none; no agent classified the cause') && two.description.includes('Whether the 2 failures share a cause'));
    assert.ok(two.description.includes('* Evidence package of the harness: WI-1\n'), 'no manifest, no mention of one');
  });

  test('a template is the project\'s own text: its language, its sections and its markup', () => {
    const markdown = ['Subject: [{{module}}] {{count}} failing', 'Priority: high', '', '## Failing', '{{#failures}}', '- **{{test}}**', '', '  ```', '  {{message}}', '  ```', '{{/failures}}', '{{^hasHypotheses}}', 'No cause known.', '{{/hasHypotheses}}'].join('\r\n');
    assert.deepEqual(ticketTemplateProblems(markdown), []);
    const facts = { module: 'Shop', qaItem: 'WI-1', commit: 'a'.repeat(40), branch: 'main', level: 'MACHINE_VERIFIED', resourceId: 'qa', suiteKind: 'node-test', suiteRef: 'b'.repeat(40), evidenceManifestSha256: null, attachments: [], at: new Date(0) };
    const draft = draftFromQaFailures({ ...facts, failures: [{ test: 'rounding', message: 'bad ``` fence </pre>', leadReason: null }] }, markdown);
    assert.deepEqual(draft, { subject: '[Shop] 1 failing', priority: 'high', description: '## Failing\n- **rounding**\n\n  ```\n  bad ` ` ` fence </ pre>\n  ```\nNo cause known.' });

    const long = draftFromQaFailures({ ...facts, failures: [{ test: 'x'.repeat(400), message: 'm', leadReason: null }] }, 'Subject: {{first.test}}\n\nbody');
    assert.equal(long.subject.length, 255, 'a subject longer than the tracker keeps is cut, not refused');
  });

  test('a template that cannot produce a draft says why', () => {
    assert.deepEqual(ticketTemplateProblems('Subject: {{modul}} {{first.name}}\n\n{{#failures}}{{tset}}{{/failures}}'), ['it uses {{modul}}, {{first.name}}, {{tset}}, which the harness does not provide']);
    assert.deepEqual(ticketTemplateProblems('Subject: x\n\n{{#failures}}{{test}}'), ['{{#failures}} is never closed.']);
    assert.deepEqual(ticketTemplateProblems('Subject: x\n\n{{#one}}a{{/many}}'), ['{{/many}} closes a section that is not open (the open one is {{#one}}).']);
    assert.match(ticketTemplateProblems('h2. No subject line\n\n{{count}} failures')[0]!, /what it renders is not a draft: the first lines need "Subject: <text>"/);
    assert.match(ticketTemplateProblems('Subject: {{module}}\nPriority: critical\n\nbody')[0]!, /"Priority:" is one of/);
    assert.throws(() => readTicketTemplate(path.join(os.tmpdir(), 'no-such-template.txt')), /does not exist/);
  });

  test('the template syntax: values, sections over lists and booleans, inverted sections, and tag lines that vanish', () => {
    const data = { name: 'A', flag: true, off: false, none: [], list: [{ item: 'x' }, { item: 'y' }], inner: { deep: 'D' }, n: 2 };
    assert.equal(renderTemplate('{{name}}-{{inner.deep}}-{{missing}}-{{ n }}', data), 'A-D--2');
    assert.equal(renderTemplate('{{#list}}[{{item}}{{name}}]{{/list}}', data), '[xA][yA]', 'a list element sees the names outside it');
    assert.equal(renderTemplate('{{#flag}}on{{/flag}}{{#off}}no{{/off}}{{^off}}off{{/off}}{{^none}}empty{{/none}}{{#n}}n={{n}}{{/n}}', data), 'onoffemptyn=2');
    assert.equal(renderTemplate('top\n{{#list}}\n- {{item}}\n{{/list}}\n  {{^none}}  \nnone\n  {{/none}}\nend', data), 'top\n- x\n- y\nnone\nend');
    assert.equal(renderTemplate('a {{#flag}}inline{{/flag}} b\n', data), 'a inline b\n', 'a tag sharing its line with text leaves the line alone');
  });
});

let pool: Pool;
let project: TestProject;
const RESOURCE = 'qa-tracker';
const person = { kind: 'human' as const, id: 'owner' };
const PLATES: FailedTest = { name: 'No permite editar un vehículo con las placas de otro', message: "Expected 'Ya existe registro con el nombre ABC-123', got 'OK'" };
const SEED: FailedTest = { name: 'lists the products of store 7', message: 'Expected 3 products, got 0' };

class FakeDeploy implements DeployAdapter {
  readonly name = 'fake-deploy';
  async deploy(): Promise<DeployResult> {
    return { ok: true, durationMs: 1, outputTail: '' };
  }
  async verify(_: unknown, commit: string): Promise<Verification> {
    return { ready: true, level: 'MACHINE_VERIFIED', reportedCommit: commit, version: { commit } };
  }
  async healthy(): Promise<boolean> {
    return true;
  }
  async logs(): Promise<string> {
    return 'app: started';
  }
}

class FailingSuite implements SuiteAdapter {
  readonly name = 'fake-suite';
  private readonly failures: FailedTest[];
  constructor(failures: FailedTest[]) {
    this.failures = failures;
  }
  async run(): Promise<SuiteResult> {
    const failed = this.failures.length;
    return { exitCode: failed ? 1 : 0, total: 5, passed: 5 - failed, failed, skipped: 0, failures: this.failures, reports: [], output: `${failed} failing\nAuthorization: ${API_KEY}`, durationMs: 1 };
  }
}

const lead = (findings: Array<[string, string]>): ResultEnvelope => ({ ...VALID_ENVELOPE, validation: 'fail', summary: 'Classified.', findings: findings.map(([location, description]) => ({ severity: 'medium', location, description })) });
const answering = (findings: Array<[string, string]>) => new FakeProvider(() => ({ envelope: lead(findings) }));
const PRODUCT = answering([[PLATES.name, 'product: existsByPlaca ignores codEmpresa (vehiculo.service.ts:88)']]);

describe('tickets for the team tracker', () => {
  before(async () => {
    pool = await openTestPool();
  });
  after(async () => {
    await pool.end();
  });
  beforeEach(async () => {
    redmine.reset();
    await resetTables(pool);
    project = await makeProject(pool, 'demo', {
      qa: {
        suite: { kind: 'node-test', repo: 'unused', ref: 'pinned-ref' },
        environment: { resourceId: RESOURCE, composeFile: 'compose.qa.yaml', port: 1, readyPath: '/health/ready', versionPath: '/version', readyTimeoutSeconds: 1 },
      },
      tracker: profile(),
      tickets: { template: SPANISH_TEMPLATE },
    });
    await upsertResource(pool, { id: RESOURCE, projectId: 'demo', url: 'http://fake', baselineSha: null }, new Date());
  });
  afterEach(() => project.cleanup());

  /** QA of the base branch itself, or of a change on top of it. */
  function qaEnvelope(id: string, change = false): WorkItemEnvelope {
    const base = git(project.repo, 'rev-parse', 'main');
    let subject: Subject = { repo: project.repo, branch: 'main', base, commit: base, diff_sha256: '0'.repeat(64) };
    if (change) {
      git(project.repo, 'checkout', '-q', '-b', `wp/${id}`);
      fs.appendFileSync(path.join(project.repo, 'src', 'money.js'), '\n// change\n');
      git(project.repo, 'commit', '-q', '-am', 'change');
      subject = { ...subject, branch: `wp/${id}`, commit: git(project.repo, 'rev-parse', 'HEAD') };
      git(project.repo, 'checkout', '-q', 'main');
    }
    return {
      id, type: 'qa', pool: 'qa', project_id: 'demo', risk: 'R1', idempotency_key: `demo:qa:${id}`,
      goal: 'Vehicles of a company keep unique plates', inputs: [{ kind: 'commit', ...subject }], scope: { allow: ['src/**'] },
      requires: ['docker', 'git'], deliverable: { kind: 'verdict' }, budget: { minutes_max: 30, on_exceed: 'abort' },
      resource_id: RESOURCE, subject, checks: [{ command: 'node', args: ['--test'] }],
    };
  }

  async function runQa(id: string, failures: FailedTest[], provider: FakeProvider, change = false): Promise<{ item: WorkItem; children: WorkItem[]; tickets: WorkItem[] }> {
    await submit(pool, qaEnvelope(id, change), new Date());
    const claimed = await claimNext(pool, { workerId: 'test-worker', capabilities: ['docker', 'git'], pools: ['qa'], ttlSeconds: 120, now: new Date() });
    assert.ok(claimed);
    await handleQa({ ...context(pool, provider, project.dataDir), qa: { deploy: new FakeDeploy(), suites: { 'node-test': new FailingSuite(failures) } } }, claimed.item, claimed.lease);
    const item = (await getWorkItem(pool, id))!;
    const children = (await listItems(pool, { rootId: id })).filter((child) => child.parentId === id);
    return { item, children, tickets: children.filter((child) => ticketOf(child)) };
  }

  test('a product failure of the base branch leaves a draft in the inbox next to the rework, and sends nothing', async () => {
    const { item, children, tickets } = await runQa('QA-1', [PLATES, SEED], answering([[PLATES.name, 'product: existsByPlaca ignores codEmpresa (vehiculo.service.ts:88)'], [SEED.name, 'data: the seed has no store 7']]));
    assert.equal(item.verdict, 'FAILED');
    assert.deepEqual(children.map((child) => child.type).sort(), ['approval', 'rework']);
    assert.equal(tickets.length, 1, 'one draft: the data failure is not a product bug');

    const approval = tickets[0]!;
    const ticket = ticketOf(approval)!;
    assert.equal(approval.envelope.approves, 'ticket');
    assert.equal(approval.envelope.goal, `Register a product bug in redmine: Inventario - QA: falla «${PLATES.name}»`);
    assert.deepEqual(ticket.tracker, { kind: 'redmine', url: redmine.url, project: 'erp-desarrollo', issueType: 1 });
    assert.deepEqual(ticket.tests, [PLATES.name]);
    assert.equal(ticket.qa_item, 'QA-1');
    assert.deepEqual(ticket.attachments, ['suite-output.txt']);

    const folder = readTicketFolder(ticket.dir);
    assert.equal(folder.hash, ticket.draft_sha256);
    assert.ok(ticket.dir.startsWith(path.join(project.dataDir, 'tickets')));
    assert.ok(folder.draft.description.includes(PLATES.message) && folder.draft.description.includes('existsByPlaca ignores codEmpresa'));
    const attached = fs.readFileSync(folder.attachments[0]!.path, 'utf8');
    assert.ok(attached.includes('2 failing') && attached.includes('<REDMINE_API_KEY>') && !attached.includes(API_KEY), 'secrets are redacted in what would be attached');

    const { rows } = await pool.query("SELECT payload FROM events WHERE work_item_id = 'QA-1' AND type = 'work_item.completed'");
    assert.equal(rows[0].payload.ticket_draft, approval.id);
    assert.deepEqual((await inbox(pool)).map((entry) => entry.id), [approval.id]);
    assert.equal(redmine.requests.length, 0, 'the tracker hears nothing before the person approves');
  });

  test('a project that declares no template gets its draft from the one shipped with the harness', async () => {
    const { tickets: _, ...rest } = (await requireProject(pool, 'demo')).profile;
    await upsertProject(pool, 'demo', rest, new Date());
    const { tickets } = await runQa('QA-1', [PLATES], PRODUCT);
    const ticket = ticketOf(tickets[0]!)!;
    assert.equal(ticket.subject, `Inventario - QA: "${PLATES.name}" fails`);
    assert.ok(readTicketFolder(ticket.dir).draft.description.startsWith('h2. Summary\nThe QA test'));
  });

  test('a failing change under way gets its rework, not a ticket; nor does a project without a tracker', async () => {
    const change = await runQa('QA-1', [PLATES], PRODUCT, true);
    assert.equal(change.item.verdict, 'FAILED');
    assert.deepEqual(change.children.map((child) => child.type), ['rework']);

    const { tracker: _, ...rest } = (await requireProject(pool, 'demo')).profile;
    await upsertProject(pool, 'demo', rest, new Date());
    const untracked = await runQa('QA-2', [PLATES], PRODUCT);
    assert.deepEqual(untracked.children.map((child) => child.type), ['rework']);
  });

  test('a failure nobody classified is a product failure by default, not a finding to report', async () => {
    const { item, tickets } = await runQa('QA-1', [PLATES], new FakeProvider(() => ({ status: 'error', envelope: null })));
    assert.equal(item.verdict, 'FAILED');
    assert.deepEqual(tickets, []);
  });

  test('approving creates the issue exactly as the draft reads and records its number', async () => {
    const { tickets } = await runQa('QA-1', [PLATES], PRODUCT);
    const approval = tickets[0]!;
    const folder = readTicketFolder(ticketOf(approval)!.dir);

    const result = await decideApproval(pool, approval.id, 'approved', person, 'confirmed with the team', new Date());
    assert.equal(result.item.verdict, 'PASSED');
    assert.equal(result.issue?.created, true);
    assert.deepEqual(result.notices, [`Created 27600 in redmine: ${redmine.url}/issues/27600`]);
    assert.equal(result.mergeCommand, null);
    assert.deepEqual(redmine.issues.map((issue) => [issue.subject, issue.description, issue.tracker_id, issue.project_id, issue.priority_id]), [[folder.draft.subject, folder.draft.description, 1, 36, 2]]);
    assert.deepEqual(redmine.issues[0]!.uploads.map((upload) => upload.filename), ['suite-output.txt']);

    const { rows: events } = await pool.query("SELECT payload FROM events WHERE type = 'tracker.issue_created'");
    assert.equal(events.length, 1);
    assert.equal(events[0].payload.issue, '27600');
    assert.equal(events[0].payload.draft_sha256, folder.hash);
    assert.equal(events[0].payload.qa_item, 'QA-1');
    assert.deepEqual(events[0].payload.tests, [PLATES.name]);
    const { rows: approvals } = await pool.query('SELECT decision, subject, subject_hash, decided_by FROM approvals');
    assert.deepEqual(approvals, [{ decision: 'approved', subject: { ticket: ticketOf(approval)!.id, draft_sha256: folder.hash, tracker: ticketOf(approval)!.tracker }, subject_hash: result.subjectHash, decided_by: 'owner' }]);
    assert.deepEqual(await issueOfApproval(pool, approval.id), { issue: '27600', url: `${redmine.url}/issues/27600`, approval: approval.id });
    assert.equal((await verifyChain(pool)).ok, true);

    const { rows: leaked } = await pool.query("SELECT count(*)::int AS n FROM events WHERE payload::text LIKE '%' || $1 || '%'", [API_KEY]);
    assert.equal(leaked[0].n, 0, 'the key is in no event');
    // The fake suite prints the key on purpose, and the evidence keeps the suite output as it came.
    assert.deepEqual(findSecretCopies(API_KEY, [path.join(project.dataDir, 'tickets')]), [], 'nor in the draft or its attachments');
    await assert.rejects(decideApproval(pool, approval.id, 'approved', person, undefined, new Date()), /not waiting for a person/);
    assert.equal(redmine.issues.length, 1);
  });

  test('a draft edited after it was proposed is not what was approved: the approval is refused until it is proposed again', async () => {
    const { tickets } = await runQa('QA-1', [PLATES], PRODUCT);
    const approval = tickets[0]!;
    const file = path.join(ticketOf(approval)!.dir, DRAFT_FILE);
    fs.writeFileSync(file, fs.readFileSync(file, 'utf8').replace('Subject: Inventario - QA:', 'Subject: Inventario - Vehículos:').replace('Priority: normal', 'Priority: high'));

    await assert.rejects(decideApproval(pool, approval.id, 'approved', person, undefined, new Date()), (error: Error) => error instanceof StaleApprovalError && /draft or its attachments changed/.test(error.message) && error.message.includes(`ticket propose ${approval.id}`));
    assert.equal(redmine.requests.length, 0);
    assert.equal((await getWorkItem(pool, approval.id))?.status, 'queued');

    const again = await proposeAgain(pool, approval.id, new Date(), person);
    assert.equal(again.created, true);
    assert.equal((await getWorkItem(pool, approval.id))?.status, 'superseded', 'one pending proposal per defect');
    assert.deepEqual((await inbox(pool)).map((entry) => entry.id), [again.id]);
    assert.equal((await getWorkItem(pool, again.id))?.parentId, 'QA-1');
    assert.equal((await proposeAgain(pool, again.id, new Date(), person)).created, false, 'the same text is the same proposal');
    await assert.rejects(decideApproval(pool, approval.id, 'approved', person, undefined, new Date()), /superseded/);

    await decideApproval(pool, again.id, 'approved', person, undefined, new Date());
    assert.deepEqual(redmine.issues.map((issue) => [issue.subject, issue.priority_id]), [[`Inventario - Vehículos: falla «${PLATES.name}»`, 3]]);
    await assert.rejects(proposeAgain(pool, again.id, new Date(), person), /already registered 27600/);
  });

  test('an issue with the same subject is linked, not created again', async () => {
    const { tickets } = await runQa('QA-1', [PLATES], PRODUCT);
    const approval = tickets[0]!;
    redmine.issues.push({ id: 26001, subject: `  inventario - qa: FALLA «${PLATES.name}» `, description: 'filed by a person', project_id: 36, tracker_id: 1, priority_id: 2, closed: false, uploads: [] });

    const result = await decideApproval(pool, approval.id, 'approved', person, undefined, new Date());
    assert.equal(result.issue?.created, false);
    assert.match(result.notices[0]!, /Nothing was created: redmine already has an issue with this subject, 26001 \(Nueva\)/);
    assert.equal(redmine.writes, 0);
    const { rows } = await pool.query("SELECT type, payload->>'issue' AS issue FROM events WHERE type LIKE 'tracker.%'");
    assert.deepEqual(rows, [{ type: 'tracker.issue_linked', issue: '26001' }]);
  });

  test('once a defect has its ticket, a later run that fails the same test proposes nothing new: while the ticket is open it is an expected failure', async () => {
    const first = await runQa('QA-1', [PLATES], PRODUCT);
    await decideApproval(pool, first.tickets[0]!.id, 'approved', person, undefined, new Date());

    const second = await runQa('QA-2', [PLATES], PRODUCT);
    assert.deepEqual(second.tickets, []);
    assert.equal(second.item.verdict, 'PASSED_WITH_WARNINGS', 'the team already knows: the failure is not counted against the base again (section 7.4)');
    const { rows } = await pool.query("SELECT payload FROM events WHERE work_item_id = 'QA-2' AND type = 'work_item.completed'");
    assert.deepEqual(rows[0].payload.expected_failures, [{ test: PLATES.name, issue: '27600', url: `${redmine.url}/issues/27600` }]);
    await assert.rejects(proposeFromQaItem(pool, project.dataDir, 'QA-2', PLATES.name, new Date(), person), /already has a ticket: 27600/);

    // The team closes the ticket: from then on the test must pass, and a run that fails it fails again.
    redmine.issues[0]!.closed = true;
    const third = await runQa('QA-3', [PLATES], PRODUCT);
    assert.equal(third.item.verdict, 'FAILED');
    assert.deepEqual(third.tickets, [], 'it still has its ticket, so nothing new is drafted');
    const completed = await pool.query("SELECT payload FROM events WHERE work_item_id = 'QA-3' AND type = 'work_item.completed'");
    assert.deepEqual(completed.rows[0].payload.known_issues, [{ test: PLATES.name, issue: '27600', url: `${redmine.url}/issues/27600` }]);
  });

  test('several product failures of one run are one draft; a later run reports only what has no ticket yet', async () => {
    const COMBO: FailedTest = { name: 'El combo lista solo los vehículos de la empresa', message: 'Expected 2 vehicles, got 5' };
    const both = answering([[PLATES.name, 'product: existsByPlaca ignores codEmpresa'], [COMBO.name, 'product: the combo query has no company filter']]);
    const first = await runQa('QA-1', [PLATES, COMBO], both);
    assert.equal(first.tickets.length, 1, 'one draft for the run, not one per test');
    const ticket = ticketOf(first.tickets[0]!)!;
    assert.deepEqual(ticket.tests, [PLATES.name, COMBO.name]);
    assert.equal(ticket.subject, `Inventario - QA: fallan 2 pruebas («${PLATES.name}» y 1 más)`);
    const draft = readTicketFolder(ticket.dir).draft.description;
    assert.ok(draft.includes(PLATES.message) && draft.includes(COMBO.message) && draft.includes('FI-03'));

    await decideApproval(pool, first.tickets[0]!.id, 'approved', person, undefined, new Date());
    assert.equal(redmine.issues.length, 1);

    const STOCK: FailedTest = { name: 'El stock no baja de cero', message: 'Expected 0, got -3' };
    const second = await runQa('QA-2', [COMBO, STOCK], answering([[COMBO.name, 'product: the combo query has no company filter'], [STOCK.name, 'product: the stock is not clamped']]));
    assert.equal(second.tickets.length, 1);
    assert.deepEqual(ticketOf(second.tickets[0]!)!.tests, [STOCK.name], 'the combo already has its ticket');
    assert.equal(second.item.verdict, 'FAILED', 'the new failure fails the run; the one with an open ticket is left out of it');
    const { rows } = await pool.query("SELECT payload FROM events WHERE work_item_id = 'QA-2' AND type = 'work_item.completed'");
    assert.deepEqual(rows[0].payload.expected_failures, [{ test: COMBO.name, issue: '27600', url: `${redmine.url}/issues/27600` }]);
    assert.equal(rows[0].payload.reasons.some((reason: string) => reason.includes(COMBO.name)), false);
    assert.equal(rows[0].payload.ticket_draft, second.tickets[0]!.id);
  });

  test('a newer run that fails the same test replaces the draft still pending', async () => {
    const first = await runQa('QA-1', [PLATES], PRODUCT);
    const second = await runQa('QA-2', [PLATES], PRODUCT);
    assert.equal((await getWorkItem(pool, first.tickets[0]!.id))?.status, 'superseded');
    assert.deepEqual((await inbox(pool)).map((entry) => entry.id), [second.tickets[0]!.id]);
  });

  test('rejecting sends nothing and keeps the draft', async () => {
    const { tickets } = await runQa('QA-1', [PLATES], PRODUCT);
    const approval = tickets[0]!;
    const result = await decideApproval(pool, approval.id, 'rejected', person, 'it is the expected behavior', new Date());
    assert.equal(result.item.verdict, 'FAILED');
    assert.match(result.notices[0]!, /No ticket was created/);
    assert.equal(redmine.requests.length, 0);
    assert.ok(fs.existsSync(path.join(ticketOf(approval)!.dir, DRAFT_FILE)));
    assert.equal(await issueOfApproval(pool, approval.id), null);
  });

  test('when the tracker refuses or the project moved to another one, nothing is recorded and the approval keeps waiting', async () => {
    const { tickets } = await runQa('QA-1', [PLATES], PRODUCT);
    const approval = tickets[0]!;
    const current = await requireProject(pool, 'demo');

    redmine.redirect = true;
    await assert.rejects(decideApproval(pool, approval.id, 'approved', person, undefined, new Date()), TrackerError);
    redmine.redirect = false;
    assert.equal((await getWorkItem(pool, approval.id))?.status, 'queued');
    assert.equal((await pool.query('SELECT count(*)::int AS n FROM approvals')).rows[0].n, 0);

    await upsertProject(pool, 'demo', { ...current.profile, tracker: profile({ project: '36' }) }, new Date());
    await assert.rejects(decideApproval(pool, approval.id, 'approved', person, undefined, new Date()), (error: Error) => error instanceof StaleApprovalError && /no longer registers its bugs/.test(error.message));
    assert.equal(redmine.issues.length, 0);

    await upsertProject(pool, 'demo', current.profile, new Date());
    assert.equal((await decideApproval(pool, approval.id, 'approved', person, undefined, new Date())).issue?.created, true);
  });

  test('a person can ask for the draft of a failed test of any finished QA run, but not for one that is not a product bug', async () => {
    const { tickets } = await runQa('QA-1', [PLATES, SEED], answering([[PLATES.name, 'product: existsByPlaca ignores codEmpresa'], [SEED.name, 'data: the seed has no store 7']]), true);
    assert.deepEqual(tickets, [], 'a change under way proposes nothing on its own');

    await assert.rejects(proposeFromQaItem(pool, project.dataDir, 'QA-1', SEED.name, new Date(), person), /blamed "lists the products of store 7" on data .*not a product bug/);
    await assert.rejects(proposeFromQaItem(pool, project.dataDir, 'QA-1', 'no such test', new Date(), person), /has no failed test named "no such test"/);
    const proposed = await proposeFromQaItem(pool, project.dataDir, 'QA-1', undefined, new Date(), person);
    assert.equal(proposed.created, true);
    assert.deepEqual(proposed.ticket.tests, [PLATES.name], 'the only failure that may be a product bug');
    const folder = readTicketFolder(proposed.ticket.dir);
    assert.ok(folder.draft.description.includes('rama wp/QA-1') && folder.draft.description.includes('MACHINE_VERIFIED'));
    assert.deepEqual(folder.attachments.map((entry) => entry.filename), ['suite-output.txt']);
    assert.equal((await getWorkItem(pool, proposed.id))?.parentId, 'QA-1');
  });

  test('registering a project again keeps the tracker a person declared', async () => {
    const first = await initPilot(pool, project.dataDir, new Date(), person, { suite: 'node-test', deploy: 'compose' });
    assert.equal(first.profile.tracker, undefined);
    await upsertProject(pool, 'demo-app', { ...first.profile, tracker: profile() }, new Date());

    const again = await initPilot(pool, project.dataDir, new Date(), person, { suite: 'node-test', deploy: 'compose' });
    assert.deepEqual(again.profile.tracker, profile());
    assert.deepEqual((await requireProject(pool, 'demo-app')).profile.tracker, profile());
  });

  test('a finding the person wrote goes through the same approval', async () => {
    const file = path.join(project.dir, 'combo.md');
    const log = path.join(project.dir, 'respuesta.json');
    fs.writeFileSync(file, 'Subject: Inventario - Vehículos: el combo lista vehículos de otra empresa\r\nPriority: high\r\n\r\nh2. Resumen\r\nEl combo no filtra por empresa.\r\n');
    fs.writeFileSync(log, '{"total":12}');
    await assert.rejects(proposeFromFile(pool, project.dataDir, 'demo', path.join(project.dir, 'missing.md'), [], new Date(), person), /There is no file/);

    const proposed = await proposeFromFile(pool, project.dataDir, 'demo', file, [log], new Date(), person);
    const item = (await getWorkItem(pool, proposed.id))!;
    assert.equal(item.parentId, null);
    assert.equal(item.pool, 'human');
    assert.equal(proposed.ticket.priority, 'high');

    await decideApproval(pool, proposed.id, 'approved', person, undefined, new Date());
    assert.deepEqual(redmine.issues.map((issue) => [issue.subject, issue.description, issue.priority_id, issue.uploads]), [['Inventario - Vehículos: el combo lista vehículos de otra empresa', 'h2. Resumen\nEl combo no filtra por empresa.', 3, [{ filename: 'respuesta.json', content: '{"total":12}' }]]]);
    await assert.rejects(proposeFromFile(pool, project.dataDir, 'demo', file, [], new Date(), person), /already registered: 27600/);
  });
});

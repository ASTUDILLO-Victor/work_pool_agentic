// The QA Lead (WP-ADR-034): it classifies the cause of each failed QA test, and the code decides the
// verdict from that classification (matrix 7.3). It can never make a failure pass.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { after, afterEach, before, beforeEach, describe, test } from 'node:test';
import type { Pool } from '../src/db/pool.ts';
import { git } from '../src/git.ts';
import type { Subject } from '../src/handlers/followups.ts';
import { applyClassification, buildLeadRequest, leadPrompt, parseClassification } from '../src/handlers/lead.ts';
import { handleQa } from '../src/handlers/qa.ts';
import type { ResultEnvelope } from '../src/provider/envelope.ts';
import { FakeProvider, VALID_ENVELOPE } from '../src/provider/fake.ts';
import type { RunOutcome } from '../src/provider/types.ts';
import type { DeployAdapter, DeployResult, FailedTest, SuiteAdapter, SuiteResult, Verification } from '../src/qa/adapters.ts';
import { verifyEvidence } from '../src/qa/evidence.ts';
import { upsertResource } from '../src/qa/resources.ts';
import { claimNext, getWorkItem, listItems, submit, type WorkItem, type WorkItemEnvelope } from '../src/queue.ts';
import { openTestPool, resetTables } from './helpers/db.ts';
import { context, makeProject, type TestProject } from './helpers/project.ts';

const SLUG: FailedTest = { name: 'slug of "Año 2026"', message: "Expected 'ano-2026', got 'año-2026'" };
const SEED: FailedTest = { name: 'lists the products of store 7', message: 'Expected 3 products, got 0' };
const LOCATOR: FailedTest = { name: 'opens the price form', message: 'Timeout 5000ms waiting for #price-form' };

const lead = (findings: Array<[string, string]>, extra: Partial<ResultEnvelope> = {}): ResultEnvelope => ({
  ...VALID_ENVELOPE,
  validation: 'fail',
  summary: 'Classified.',
  findings: findings.map(([location, description]) => ({ severity: 'medium', location, description })),
  ...extra,
});

describe('reading the classification', () => {
  test('one finding per failing test, matched by its name even when numbered or quoted', () => {
    const parsed = parseClassification([SLUG, SEED], lead([
      [`1. ${SLUG.name}`, 'product: slugify keeps the ñ (src/slugify.js:3)'],
      [`"${SEED.name}"`, 'Data: the seed has no store 7 (db/03-seed.sql)'],
    ]));
    assert.deepEqual(parsed.failures.map((f) => [f.test, f.cause, f.classified]), [[SLUG.name, 'product', true], [SEED.name, 'data', true]]);
    assert.equal(parsed.failures[1]!.reason, 'the seed has no store 7 (db/03-seed.sql)');
    assert.deepEqual(parsed.problems, []);
  });

  test('a failure left out, a finding for another test or without a cause: the failure counts as product', () => {
    const parsed = parseClassification([SLUG, SEED], lead([
      ['some other test', 'automation: whatever'],
      [SEED.name, 'it is the data, I think'],
    ]));
    assert.deepEqual(parsed.failures.map((f) => [f.cause, f.classified]), [['product', false], ['product', false]]);
    assert.equal(parsed.problems.length, 3);
  });

  test('a second classification of the same test does not override the first', () => {
    const parsed = parseClassification([SLUG], lead([[SLUG.name, 'product: wrong'], [SLUG.name, 'automation: test is wrong']]));
    assert.equal(parsed.failures[0]!.cause, 'product');
    assert.match(parsed.problems[0]!, /more than once/);
  });

  test('without a usable Lead run every failure counts as product', () => {
    const parsed = parseClassification([SLUG, SEED], null, 'the Lead run ended with timeout and no usable result');
    assert.deepEqual(parsed.failures.map((f) => f.cause), ['product', 'product']);
    assert.deepEqual(parsed.problems, ['the Lead run ended with timeout and no usable result']);
  });
});

describe('matrix 7.3 over the classification', () => {
  const classify = (findings: Array<[string, string]>, failures = [SLUG, SEED, LOCATOR]) => applyClassification({ blocked: [] }, parseClassification(failures, lead(findings)));

  test('product failures fail the change; only they are the contract, the rest is noted as not the developer\'s', () => {
    const result = classify([[SLUG.name, 'product: keeps the ñ'], [SEED.name, 'data: no store 7'], [LOCATOR.name, 'automation: the form id changed in the suite only']]);
    assert.equal(result.judgement.verdict, 'FAILED');
    assert.deepEqual(result.contract, [`QA test "${SLUG.name}" failed: ${SLUG.message}`]);
    assert.deepEqual(result.judgement.reasons, result.contract);
    assert.ok(result.notes.some((note) => note.startsWith(`Not part of this rework: QA test "${SEED.name}" (data)`)));
  });

  test('only data or automation failures block QA for the person, with no contract', () => {
    const result = classify([[SLUG.name, 'automation: wrong expectation'], [SEED.name, 'data: no store 7'], [LOCATOR.name, 'automation: stale locator']]);
    assert.equal(result.judgement.verdict, 'BLOCKED');
    assert.deepEqual(result.contract, []);
    assert.match(result.judgement.reasons[1]!, /cannot judge the product \(data\): no store 7/);
  });

  test('an environment cause means the run cannot judge the product', () => {
    const result = classify([[SLUG.name, 'product: keeps the ñ'], [SEED.name, 'environment: financiero answered 502'], [LOCATOR.name, 'automation: stale locator']]);
    assert.equal(result.judgement.verdict, 'INFRA_FAILURE');
    assert.deepEqual(result.contract, []);
    assert.match(result.judgement.reasons[0]!, /because of the environment: financiero answered 502/);
  });

  test('tests that cannot run as written stay in the reasons', () => {
    const result = applyClassification({ blocked: [{ name: 'undefined step', message: 'Undefined' }] }, parseClassification([SLUG], lead([[SLUG.name, 'product: x']])));
    assert.equal(result.judgement.reasons.at(-1), 'QA test "undefined step" cannot run as written: Undefined');
  });
});

let pool: Pool;
let project: TestProject;
const RESOURCE = 'qa-lead';

before(async () => {
  pool = await openTestPool();
});
after(async () => {
  await pool.end();
});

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
    return 'financiero: GET /iva 200';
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
    return { exitCode: failed ? 1 : 0, total: 5, passed: 5 - failed, failed, skipped: 0, failures: this.failures, reports: [], output: `${failed} failing`, durationMs: 1 };
  }
}

describe('the Lead in the QA flow', () => {
  beforeEach(async () => {
    await resetTables(pool);
    project = await makeProject(pool, 'demo', {
      qa: {
        suite: { kind: 'node-test', repo: 'unused', ref: 'pinned-ref' },
        environment: { resourceId: RESOURCE, composeFile: 'compose.qa.yaml', port: 1, readyPath: '/health/ready', versionPath: '/version', readyTimeoutSeconds: 1 },
      },
    });
    await upsertResource(pool, { id: RESOURCE, projectId: 'demo', url: 'http://fake', baselineSha: null }, new Date());
  });
  afterEach(() => project.cleanup());

  function qaEnvelope(): WorkItemEnvelope {
    const commit = git(project.repo, 'rev-parse', 'main');
    const subject: Subject = { repo: project.repo, branch: 'main', base: commit, commit, diff_sha256: '0'.repeat(64) };
    return {
      id: 'QA-1', type: 'qa', pool: 'qa', project_id: 'demo', risk: 'R1', idempotency_key: 'demo:qa:QA-1',
      goal: 'Slugs drop accents and the ñ', inputs: [{ kind: 'commit', ...subject }], scope: { allow: ['src/**'] },
      requires: ['docker', 'git'], deliverable: { kind: 'verdict' }, budget: { minutes_max: 30, on_exceed: 'abort' },
      resource_id: RESOURCE, subject, checks: [{ command: 'node', args: ['--test'] }],
    };
  }

  async function runQa(failures: FailedTest[], provider: FakeProvider): Promise<{ item: WorkItem; next: WorkItem }> {
    await submit(pool, qaEnvelope(), new Date());
    const claimed = await claimNext(pool, { workerId: 'test-worker', capabilities: ['docker', 'git'], pools: ['qa'], ttlSeconds: 120, now: new Date() });
    assert.ok(claimed);
    await handleQa({ ...context(pool, provider, project.dataDir), qa: { deploy: new FakeDeploy(), suites: { 'node-test': new FailingSuite(failures) } } }, claimed.item, claimed.lease);
    const item = (await getWorkItem(pool, 'QA-1'))!;
    const next = (await listItems(pool, { rootId: 'QA-1' })).find((i) => i.parentId === 'QA-1')!;
    return { item, next };
  }

  const answering = (findings: Array<[string, string]>, overrides: Partial<RunOutcome> = {}) => new FakeProvider(() => ({ envelope: lead(findings), ...overrides }));

  test('a suite defect blocks QA for the person instead of sending the developer to match a broken test', async () => {
    const provider = answering([[LOCATOR.name, 'automation: the suite still waits for #price-form, renamed in its own fixtures']]);
    const { item, next } = await runQa([LOCATOR], provider);
    assert.equal(item.verdict, 'BLOCKED');
    assert.equal(next.type, 'approval', 'no rework');
    assert.match(String(next.envelope.note), /QA BLOCKED: QA test "opens the price form" cannot judge the product \(automation\)/);

    const request = provider.requests[0]!;
    assert.deepEqual(request.allowedTools, ['Read', 'Glob', 'Grep']);
    assert.deepEqual(request.guard?.writeAllow, []);
    assert.ok(request.prompt.includes(`1. ${LOCATOR.name}`) && request.prompt.includes('financiero: GET /iva 200'));
    assert.ok(fs.existsSync(path.join(request.cwd, '..')) && !fs.existsSync(request.cwd), 'the Lead workspace is removed afterwards');

    const evidence = path.join(project.dataDir, 'evidence', 'QA-1');
    assert.deepEqual(verifyEvidence(evidence), []);
    const classification = JSON.parse(fs.readFileSync(path.join(evidence, 'classification.json'), 'utf8'));
    assert.equal(classification.failures[0].cause, 'automation');
    assert.equal(JSON.parse(fs.readFileSync(path.join(evidence, 'verdict.json'), 'utf8')).beforeClassification, 'FAILED');
    const { rows } = await pool.query("SELECT notes FROM runs WHERE work_item_id = 'QA-1'");
    assert.equal(rows[0].notes.role, 'lead');
  });

  test('a product failure next to a data failure: the rework gets only the product failure as its contract', async () => {
    const { item, next } = await runQa([SLUG, SEED], answering([[SLUG.name, 'product: slugify keeps the ñ (src/slugify.js:2)'], [SEED.name, 'data: the seed has no store 7']]));
    assert.equal(item.verdict, 'FAILED');
    assert.equal(next.type, 'rework');
    assert.deepEqual(next.envelope.contract, [`QA test "${SLUG.name}" failed: ${SLUG.message}`]);
    const findings = next.envelope.prior_findings as string[];
    assert.ok(findings.includes(`Lead on "${SLUG.name}": slugify keeps the ñ (src/slugify.js:2)`));
    assert.ok(findings.some((f) => f.startsWith(`Not part of this rework: QA test "${SEED.name}" (data)`)));
  });

  test('an environment cause is an infrastructure failure: no rework, and QA runs again later (WP-ADR-037)', async () => {
    const { item, next } = await runQa([SEED], answering([[SEED.name, 'environment: financiero answered 502 in the logs']]));
    assert.equal(item.status, 'retry_scheduled');
    assert.equal(next, undefined, 'no rework, and no approval before the last attempt');
    const { rows } = await pool.query("SELECT payload FROM events WHERE work_item_id = 'QA-1' AND type = 'work_item.retry_scheduled'");
    assert.deepEqual(rows[0].payload.reasons, [`QA test "${SEED.name}" failed because of the environment: financiero answered 502 in the logs`]);
  });

  test('a Lead run that fails changes nothing: every failure is a product failure, as before', async () => {
    const { item, next } = await runQa([SLUG, SEED], new FakeProvider(() => ({ status: 'error', envelope: null })));
    assert.equal(item.verdict, 'FAILED');
    assert.equal(next.type, 'rework');
    assert.equal((next.envelope.contract as string[]).length, 2);
    assert.ok((next.envelope.prior_findings as string[]).includes('Lead: the Lead run ended with error and no usable result'));
  });

  test('a passing QA does not call the Lead', async () => {
    const provider = new FakeProvider();
    const { item } = await runQa([], provider);
    assert.equal(item.verdict, 'PASSED');
    assert.equal(provider.requests.length, 0);
  });
});

test('the Lead prompt states the causes, the conservative default and that it cannot pass a test', () => {
  const subject: Subject = { repo: 'r', branch: 'b', base: 'a'.repeat(40), commit: 'c'.repeat(40), diff_sha256: '0'.repeat(64) };
  const item = { envelope: { goal: 'Slugs drop accents', contract: ['QA test "x" failed: y'] } } as unknown as WorkItem;
  const prompt = leadPrompt({ item, subject, level: 'MACHINE_VERIFIED', failures: [SLUG], suiteOutput: 'out', logs: '', diff: '+x', suiteAvailable: false });
  for (const expected of ['product:', 'data:', 'automation:', 'environment:', 'the cause is product', 'nothing you write can make a failing test pass', 'Goal of the change: Slugs drop accents', 'QA test "x" failed: y', 'The source of the QA suite is not available']) {
    assert.ok(prompt.includes(expected), `prompt lacks: ${expected}`);
  }
  const request = buildLeadRequest({ project: { id: 'p', profile: { repo: 'r', defaultBranch: 'main', context: 'ctx', dev: {} as never, review: {} as never } }, root: '/w', appRoot: '/w/app', prompt, runId: 'QA#01', rawDir: '/raw', model: 'opus' });
  assert.deepEqual([request.effort, request.maxBudgetUsd, request.guard?.commands], ['medium', 1, []]);
});

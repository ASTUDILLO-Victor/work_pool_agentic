import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, test } from 'node:test';
import { deriveQaVerdict } from '../src/handlers/verdicts.ts';
import type { SuiteResult } from '../src/qa/adapters.ts';
import { k0lmenaEnvironment, parseCucumberMessages, variablesRead } from '../src/qa/suite-k0lmena.ts';

// Minimal Cucumber message streams: one scenario per pickle, its steps and the results of each attempt.
interface Scenario {
  name: string;
  steps?: string[];
  /** One entry per attempt: the status of each step, in order. Missing statuses mean the attempt never finished. */
  attempts: Array<string[] | 'unfinished'>;
  messages?: string[];
}

function stream(...scenarios: Scenario[]): string {
  const lines: object[] = [];
  scenarios.forEach((scenario, s) => {
    const steps = scenario.steps ?? ['envío un GET a "/x"', 'el status de la respuesta es 200'];
    lines.push({ pickle: { id: `p${s}`, name: scenario.name, uri: 'api/features/a.feature', steps: steps.map((text, i) => ({ id: `p${s}s${i}`, text })) } });
    lines.push({ testCase: { id: `t${s}`, pickleId: `p${s}`, testSteps: [{ id: `t${s}h`, hookId: 'h1' }, ...steps.map((_, i) => ({ id: `t${s}s${i}`, pickleStepId: `p${s}s${i}` }))] } });
    scenario.attempts.forEach((attempt, a) => {
      const started = `t${s}a${a}`;
      lines.push({ testCaseStarted: { id: started, testCaseId: `t${s}`, attempt: a } });
      if (attempt === 'unfinished') return;
      lines.push({ testStepFinished: { testCaseStartedId: started, testStepId: `t${s}h`, testStepResult: { status: 'PASSED' } } });
      attempt.forEach((status, i) => {
        const message = status === 'FAILED' || status === 'AMBIGUOUS' ? (scenario.messages?.[i] ?? `Error: \u001b[31mexpected 200\u001b[39m\n\nReceived: 500\n    at World.<anonymous> (C:\\suite\\steps.ts:${i}:1)`) : undefined;
        lines.push({ testStepFinished: { testCaseStartedId: started, testStepId: `t${s}s${i}`, testStepResult: { status, ...(message ? { message } : {}) } } });
      });
      lines.push({ testCaseFinished: { testCaseStartedId: started, willBeRetried: a < scenario.attempts.length - 1 } });
    });
  });
  return lines.map((line) => JSON.stringify(line)).join('\n');
}

describe('Cucumber messages (WP-ADR-029)', () => {
  test('counts each scenario once and reports the step that failed, without colors nor stack frames', () => {
    const result = parseCucumberMessages(stream(
      { name: 'ok', attempts: [['PASSED', 'PASSED']] },
      { name: 'broken', attempts: [['PASSED', 'FAILED']] },
      { name: 'not reached', attempts: [['SKIPPED', 'SKIPPED']] },
    ));
    assert.deepEqual({ total: result.total, passed: result.passed, failed: result.failed, skipped: result.skipped }, { total: 3, passed: 1, failed: 1, skipped: 1 });
    assert.deepEqual(result.failures, [{ name: 'broken', message: 'step "el status de la respuesta es 200": expected 200 Received: 500' }]);
  });

  test('undefined, ambiguous and pending steps block the scenario instead of failing it', () => {
    const result = parseCucumberMessages(stream(
      { name: 'undefined', attempts: [['PASSED', 'UNDEFINED']] },
      { name: 'ambiguous', attempts: [['AMBIGUOUS', 'SKIPPED']], messages: ['Multiple step definitions match'] },
      { name: 'pending', attempts: [['PASSED', 'PENDING']] },
    ));
    assert.equal(result.failed, 0);
    assert.equal(result.passed, 0);
    assert.deepEqual(result.blocked, [
      { name: 'undefined', message: 'undefined step: step "el status de la respuesta es 200"' },
      { name: 'ambiguous', message: 'step "envío un GET a "/x"": Multiple step definitions match' },
      { name: 'pending', message: 'pending step: step "el status de la respuesta es 200"' },
    ]);
  });

  test('a pass on a retry is flaky and names the attempt that failed; a fail on every attempt is a failure', () => {
    const result = parseCucumberMessages(stream(
      { name: 'flaky', attempts: [['PASSED', 'FAILED'], ['PASSED', 'PASSED']] },
      { name: 'always broken', attempts: [['FAILED', 'SKIPPED'], ['FAILED', 'SKIPPED']] },
    ));
    assert.equal(result.passed, 1);
    assert.equal(result.failed, 1);
    assert.deepEqual(result.flaky, ['flaky (attempt 1 failed at step "el status de la respuesta es 200": expected 200 Received: 500)']);
    assert.equal(result.failures[0]?.name, 'always broken');
  });

  test('a scenario that never finished fails closed, and a cut last line is ignored', () => {
    const cut = `${stream({ name: 'cut off', attempts: ['unfinished'] })}\n{"testCaseFinished":{"testCa`;
    const result = parseCucumberMessages(cut);
    assert.deepEqual(result.failures, [{ name: 'cut off', message: 'the scenario did not finish' }]);
  });

  test('scenarios that share a name, as outline examples do, are numbered', () => {
    const result = parseCucumberMessages(stream(
      { name: 'slug', attempts: [['PASSED', 'FAILED']] },
      { name: 'slug', attempts: [['PASSED', 'PASSED']] },
      { name: 'slug', attempts: [['PASSED', 'FAILED']] },
    ));
    assert.deepEqual(result.failures.map((f) => f.name), ['slug (example 1)', 'slug (example 3)']);
  });

  test('an empty stream has no tests', () => {
    assert.equal(parseCucumberMessages('').total, 0);
  });
});

// Real streams from the adapter run against a stub of demo-app (2026-12-14), reduced to the messages
// the parser reads and without stack frames. pilot: the 7 cases of demo-qa-k0lmena. mixed: the same
// plus a broken contract, an undefined step and an endpoint that fails once, with one retry.
describe('Cucumber messages of real k0lmena runs', () => {
  const fixture = (name: string) => fs.readFileSync(path.join(import.meta.dirname, 'fixtures', 'k0lmena', `${name}.ndjson`), 'utf8');

  test('the pilot suite: 7 of 7', () => {
    const result = parseCucumberMessages(fixture('pilot'));
    assert.deepEqual({ total: result.total, passed: result.passed, failed: result.failed, blocked: result.blocked, flaky: result.flaky }, { total: 7, passed: 7, failed: 0, blocked: [], flaky: [] });
  });

  test('a broken contract fails, an undefined step blocks, a pass on the retry is flaky', () => {
    const result = parseCucumberMessages(fixture('mixed'));
    assert.deepEqual({ total: result.total, passed: result.passed, failed: result.failed, skipped: result.skipped }, { total: 10, passed: 8, failed: 1, skipped: 0 });
    assert.deepEqual(result.failures, [{ name: 'A contract the product breaks', message: 'step "el status de la respuesta es 418": {"status":"ok"} expect(received).toBe(expected) // Object.is equality Expected: 418 Received: 200' }]);
    assert.deepEqual(result.blocked, [{ name: 'A step nobody defined', message: 'undefined step: step "la respuesta baila un tango"' }]);
    assert.deepEqual(result.flaky, ['An endpoint that fails once (attempt 1 failed at step "el status de la respuesta es 200": {"calls":1} expect(received).toBe(expected) // Object.is equality Expected: 200 Received: 500)']);
    assert.equal(deriveQaVerdict({ deployOk: true, ready: true, level: 'MACHINE_VERIFIED', healthyAfter: true, suite: { exitCode: 1, ...result } }).verdict, 'FAILED');
  });
});

describe('QA verdict with blocked and flaky tests', () => {
  const base = { deployOk: true, ready: true, level: 'MACHINE_VERIFIED' as const, healthyAfter: true };
  const suite = (over: Partial<SuiteResult>) => ({ exitCode: 0, total: 3, failed: 0, failures: [], ...over });

  test('a blocked test blocks QA: reworking the code cannot fix the suite', () => {
    const judgement = deriveQaVerdict({ ...base, suite: suite({ exitCode: 1, blocked: [{ name: 'x', message: 'undefined step: y' }] }) });
    assert.equal(judgement.verdict, 'BLOCKED');
    assert.deepEqual(judgement.reasons, ['QA test "x" cannot run as written: undefined step: y']);
  });

  test('a product failure wins over a blocked test, and both are reported', () => {
    const judgement = deriveQaVerdict({ ...base, suite: suite({ exitCode: 1, failed: 1, failures: [{ name: 'a', message: 'm' }], blocked: [{ name: 'b', message: 'n' }] }) });
    assert.equal(judgement.verdict, 'FAILED');
    assert.equal(judgement.reasons.length, 2);
  });

  test('a flaky test caps the verdict at PASSED_WITH_WARNINGS (section 7.4)', () => {
    const judgement = deriveQaVerdict({ ...base, suite: suite({ flaky: ['f (attempt 1 failed at ...)'] }) });
    assert.equal(judgement.verdict, 'PASSED_WITH_WARNINGS');
    assert.match(judgement.reasons[0]!, /flaky: f \(attempt 1/);
  });

  test('a suite that could not be prepared is an infrastructure failure, not a blocked suite', () => {
    const judgement = deriveQaVerdict({ ...base, suite: suite({ total: 0, exitCode: null, setupError: 'npm ci of the k0lmena engine exited with 1' }) });
    assert.equal(judgement.verdict, 'INFRA_FAILURE');
  });
});

describe('k0lmena environment', () => {
  test('what the engine reads comes from the harness or the suite, never from the worker', () => {
    const engine = fs.mkdtempSync(path.join(os.tmpdir(), 'k0lmena-env-'));
    try {
      fs.mkdirSync(path.join(engine, 'tools'));
      fs.writeFileSync(path.join(engine, 'tools', 'a.ts'), "const t = process.env.TAGS; const k = process.env['API_KEY'];");
      fs.mkdirSync(path.join(engine, 'node_modules'));
      fs.writeFileSync(path.join(engine, 'node_modules', 'b.js'), 'process.env.FROM_A_DEPENDENCY');
      assert.deepEqual([...variablesRead(engine)].sort(), ['API_KEY', 'TAGS']);

      const saved = { ...process.env };
      Object.assign(process.env, { TAGS: '@left-in-a-terminal', API_KEY: 'worker-key', CLAUDE_PLUGIN_ROOT: 'x', npm_config_loglevel: 'silent' });
      try {
        const env = k0lmenaEnvironment(engine, 'C:/suite', { kind: 'k0lmena', repo: 'r', ref: 'c', profile: 'api' }, 'http://127.0.0.1:58080');
        assert.equal(env.TAGS, '');
        assert.equal(env.API_KEY, undefined);
        assert.equal(env.CLAUDE_PLUGIN_ROOT, undefined);
        assert.equal(env.npm_config_loglevel, undefined);
        assert.deepEqual([env.API_BASEURL, env.BASEURL, env.APP_URL], ['http://127.0.0.1:58080', 'http://127.0.0.1:58080', 'http://127.0.0.1:58080']);
        assert.deepEqual([env.K0LMENIA_PROYECTO, env.BROWSER, env.PARALLEL, env.EVIDENCE, env.CI], ['C:/suite', 'chromium', '0', 'captura', '1']);
      } finally {
        for (const key of Object.keys(process.env)) if (!(key in saved)) delete process.env[key];
        Object.assign(process.env, saved);
      }
    } finally {
      fs.rmSync(engine, { recursive: true, force: true });
    }
  });
});

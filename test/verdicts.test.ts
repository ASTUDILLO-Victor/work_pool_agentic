import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { outOfScope } from '../src/handlers/dev.ts';
import { deriveDevVerdict, deriveReviewVerdict, type CheckResult } from '../src/handlers/verdicts.ts';
import type { ResultEnvelope } from '../src/provider/envelope.ts';

const envelope = (overrides: Partial<ResultEnvelope> = {}): ResultEnvelope => ({
  status: 'complete',
  confidence: 'high',
  validation: 'pass',
  summary: 's',
  deliverables: [],
  findings: [],
  limits: ['none'],
  ...overrides,
});
const passing: CheckResult = { command: 'node --test', exitCode: 0, passed: true, timedOut: false, outputTail: '' };
const failing: CheckResult = { command: 'node --test', exitCode: 1, passed: false, timedOut: false, outputTail: 'fail' };
const base = { runStatus: 'ok' as const, envelope: envelope(), checks: [passing], changed: ['src/a.js'], outOfScope: [] };

describe('dev verdict (WP-ADR-016)', () => {
  test('PASSED needs every fact', () => {
    assert.equal(deriveDevVerdict(base).verdict, 'PASSED');
  });

  test('a failing check, a stray file or no change at all is FAILED with its reasons', () => {
    const failed = deriveDevVerdict({ ...base, checks: [failing], outOfScope: ['test/x.js'] });
    assert.equal(failed.verdict, 'FAILED');
    assert.equal(failed.reasons.length, 2);
    assert.equal(deriveDevVerdict({ ...base, changed: [] }).verdict, 'FAILED');
  });

  test('an agent that could not verify never reaches PASSED, even when the checks pass', () => {
    assert.equal(deriveDevVerdict({ ...base, envelope: envelope({ validation: 'not_verifiable' }) }).verdict, 'PASSED_WITH_WARNINGS');
  });

  test('blocked, infrastructure and missing envelope', () => {
    assert.equal(deriveDevVerdict({ ...base, envelope: envelope({ status: 'blocked' }) }).verdict, 'BLOCKED');
    assert.equal(deriveDevVerdict({ ...base, runStatus: 'timeout' }).verdict, 'INFRA_FAILURE');
    // A guard that never ran is this machine failing, not the change: it is tried again, never sent back as rework.
    assert.deepEqual(deriveDevVerdict({ ...base, runStatus: 'guard_unavailable' }), { verdict: 'INFRA_FAILURE', status: 'failed', reasons: ['the agent run ended with guard_unavailable'] });
    assert.equal(deriveDevVerdict({ ...base, runStatus: 'budget_exceeded' }).verdict, 'FAILED');
    assert.equal(deriveDevVerdict({ ...base, envelope: null }).verdict, 'FAILED');
  });
});

describe('review verdict', () => {
  test('maps the reviewer envelope', () => {
    assert.equal(deriveReviewVerdict('ok', envelope()).verdict, 'PASSED');
    const failed = deriveReviewVerdict('ok', envelope({ validation: 'fail', findings: [{ severity: 'high', location: 'src/a.js:3', description: 'off by one' }] }));
    assert.equal(failed.verdict, 'FAILED');
    assert.deepEqual(failed.reasons, ['[high] src/a.js:3: off by one']);
    assert.equal(deriveReviewVerdict('ok', envelope({ validation: 'not_verifiable' })).verdict, 'NEEDS_REVIEW');
    assert.equal(deriveReviewVerdict('error', null).verdict, 'NEEDS_REVIEW');
    assert.equal(deriveReviewVerdict('usage_limit', null).verdict, 'INFRA_FAILURE');
    assert.equal(deriveReviewVerdict('guard_unavailable', null).verdict, 'INFRA_FAILURE');
  });
});

test('out of scope: outside allow, inside deny, or protected', () => {
  assert.deepEqual(outOfScope(['src/a.js', 'test/a.js', 'src/gen/x.js', '.claude/settings.json'], { allow: ['src/**', '.claude/**'], deny: ['src/gen/**'] }), ['test/a.js', 'src/gen/x.js', '.claude/settings.json']);
});

import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { approvalItem, reviewItem, reworkItem, type Subject } from '../src/handlers/followups.ts';
import { devPrompt, reviewPrompt } from '../src/handlers/prompts.ts';
import type { WorkItem, WorkItemEnvelope } from '../src/queue.ts';

const subject: Subject = { repo: 'r', branch: 'b', base: 'base', commit: 'head', diff_sha256: 'x' };
const now = new Date('2026-12-09T12:00:00Z');

function item(type: WorkItem['type'], extra: Partial<WorkItemEnvelope> = {}): WorkItem {
  const envelope: WorkItemEnvelope = {
    id: `${type}-1`,
    type,
    pool: type === 'qa' ? 'qa' : 'dev',
    project_id: 'demo',
    risk: 'R1',
    idempotency_key: `k-${type}`,
    goal: 'Refactor slugify for readability; slug output must not change.',
    inputs: [{ kind: 'x' }],
    scope: { allow: ['src/**', 'test/**'] },
    deliverable: { kind: 'patch' },
    budget: { minutes_max: 10, on_exceed: 'abort' },
    checks: [{ command: 'node', args: ['--test'] }],
    ...extra,
  };
  return { id: envelope.id, type, pool: envelope.pool, projectId: 'demo', risk: 'R1', priority: 1, status: 'completed', verdict: null, requires: [], attempts: 1, parentId: null, resourceId: null, branch: null, envelope, createdAt: now, updatedAt: now };
}

const QA_FAILURE = 'QA test ""Hello World" becomes "hello-world"" failed: expected hello-world, got hello_world';

describe('product contract along the chain', () => {
  test('a QA failure becomes the contract of the rework and of every later item', () => {
    const rework = reworkItem(item('qa'), ['finding'], { baseRef: 'head', baseSha: 'base' }, now, [QA_FAILURE]);
    assert.deepEqual(rework.contract, [QA_FAILURE]);

    const review = reviewItem(item('rework', { contract: rework.contract }), subject, now);
    assert.deepEqual(review.contract, [QA_FAILURE], 'the reviewer gets it too');
    const secondRework = reworkItem(item('review', { contract: review.contract }), ['review finding'], { baseRef: 'head', baseSha: 'base' }, now);
    assert.deepEqual(secondRework.contract, [QA_FAILURE]);
    assert.deepEqual(approvalItem(item('review', { contract: review.contract }), subject, 'n', now).contract, [QA_FAILURE]);
  });

  test('items with no QA failure upstream carry no contract', () => {
    assert.equal(reviewItem(item('dev'), subject, now).contract, undefined);
  });

  test('developer and reviewer prompts state the contract and forbid bending the tests to the bug', () => {
    const withContract = item('rework', { contract: [QA_FAILURE] });
    for (const prompt of [devPrompt(withContract), reviewPrompt(withContract, 'diff', ['node --test'])]) {
      assert.match(prompt, /Product contract/);
      assert.match(prompt, /Do not change unit tests or code to match the failing behavior/);
      assert.ok(prompt.includes('hello-world'));
    }
    assert.doesNotMatch(devPrompt(item('dev')), /Product contract/);
  });
});

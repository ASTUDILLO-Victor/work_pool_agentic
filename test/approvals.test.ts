import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { after, afterEach, before, beforeEach, describe, test } from 'node:test';
import { decideApproval, inbox, StaleApprovalError } from '../src/approvals.ts';
import type { Pool } from '../src/db/pool.ts';
import { verifyChain } from '../src/events.ts';
import { diffText, git, sha256 } from '../src/git.ts';
import type { Subject } from '../src/handlers/followups.ts';
import { getWorkItem, submit, type WorkItemEnvelope } from '../src/queue.ts';
import { openTestPool, resetTables } from './helpers/db.ts';
import { makeProject, type TestProject } from './helpers/project.ts';

let pool: Pool;
let project: TestProject;
const person = { kind: 'human' as const, id: 'owner' };

before(async () => {
  pool = await openTestPool();
});
after(async () => {
  await pool.end();
});
beforeEach(async () => {
  await resetTables(pool);
  project = await makeProject(pool);
});
afterEach(() => project.cleanup());

function changeOnBranch(branch: string): Subject {
  const base = git(project.repo, 'rev-parse', 'main');
  git(project.repo, 'checkout', '-q', '-b', branch);
  fs.appendFileSync(path.join(project.repo, 'src', 'money.js'), '\n// change\n');
  git(project.repo, 'commit', '-q', '-am', 'change');
  const commit = git(project.repo, 'rev-parse', 'HEAD');
  git(project.repo, 'checkout', '-q', 'main');
  return { repo: project.repo, branch, base, commit, diff_sha256: sha256(diffText(project.repo, base, commit)) };
}

function approvalEnvelope(id: string, subject: Subject | null): WorkItemEnvelope {
  return {
    id,
    type: 'approval',
    pool: 'human',
    project_id: 'demo',
    risk: 'R1',
    idempotency_key: `demo:approval:${id}`,
    goal: 'Approve the change',
    inputs: [{ kind: 'commit', ...(subject ?? {}) }],
    scope: { allow: ['src/**'] },
    deliverable: { kind: 'verdict' },
    budget: { minutes_max: 60, on_exceed: 'escalate' },
    subject,
    note: 'QA passed',
  };
}

describe('approvals', () => {
  test('approving records the decision bound to the subject hash and prints the merge for the person', async () => {
    const subject = changeOnBranch('wp/A');
    await submit(pool, approvalEnvelope('AP-1', subject), new Date());
    assert.deepEqual((await inbox(pool)).map((i) => i.id), ['AP-1']);

    const result = await decideApproval(pool, 'AP-1', 'approved', person, 'looks good', new Date());
    assert.equal(result.item.verdict, 'PASSED');
    assert.match(result.subjectHash ?? '', /^[0-9a-f]{64}$/);
    assert.match(result.mergeCommand ?? '', /merge --no-ff wp\/A$/);
    assert.ok(!(result.mergeCommand ?? '').includes('\\'), 'the printed command has no backslashes, so it works in bash too');
    assert.equal(git(project.repo, 'rev-parse', 'main'), subject.base, 'the harness never merges');

    const { rows } = await pool.query('SELECT decision, subject_hash, decided_by FROM approvals');
    assert.deepEqual(rows, [{ decision: 'approved', subject_hash: result.subjectHash, decided_by: 'owner' }]);
    assert.deepEqual(await inbox(pool), []);
    assert.equal((await verifyChain(pool)).ok, true);
  });

  test('on a base branch that mirrors a team branch, approving prints no local merge (WP-ADR-032)', async () => {
    project.cleanup();
    project = await makeProject(pool, 'demo', { upstream: { source: 'C:/team/inventario', ref: 'refs/remotes/origin/development' } });
    const subject = changeOnBranch('wp/M');
    await submit(pool, approvalEnvelope('AP-1', subject), new Date());

    const result = await decideApproval(pool, 'AP-1', 'approved', person, undefined, new Date());
    assert.equal(result.item.verdict, 'PASSED');
    assert.equal(result.mergeCommand, null);
    assert.ok(result.notices.some((notice) => /Nothing is merged locally: the base branch mirrors refs\/remotes\/origin\/development/.test(notice)));
    assert.equal(git(project.repo, 'rev-parse', 'main'), subject.base);
  });

  test('a new commit on the branch after review makes the approval stale', async () => {
    const subject = changeOnBranch('wp/B');
    await submit(pool, approvalEnvelope('AP-1', subject), new Date());
    git(project.repo, 'checkout', '-q', 'wp/B');
    fs.appendFileSync(path.join(project.repo, 'src', 'money.js'), '// sneaked in\n');
    git(project.repo, 'commit', '-q', '-am', 'later change');
    git(project.repo, 'checkout', '-q', 'main');

    await assert.rejects(decideApproval(pool, 'AP-1', 'approved', person, undefined, new Date()), StaleApprovalError);
    assert.equal((await getWorkItem(pool, 'AP-1'))?.status, 'queued', 'still waiting');
  });

  test('a subject whose diff hash does not match is refused', async () => {
    const subject = { ...changeOnBranch('wp/C'), diff_sha256: '0'.repeat(64) };
    await submit(pool, approvalEnvelope('AP-1', subject), new Date());
    await assert.rejects(decideApproval(pool, 'AP-1', 'approved', person, undefined, new Date()), /diff no longer matches/);
  });

  test('rejecting needs no hash check and closes the item as FAILED', async () => {
    await submit(pool, approvalEnvelope('AP-1', null), new Date());
    const result = await decideApproval(pool, 'AP-1', 'rejected', person, 'not what we want', new Date());
    assert.equal(result.item.verdict, 'FAILED');
    assert.equal(result.mergeCommand, null);
    await assert.rejects(decideApproval(pool, 'AP-1', 'approved', person, undefined, new Date()), /not waiting for a person/);
  });
});

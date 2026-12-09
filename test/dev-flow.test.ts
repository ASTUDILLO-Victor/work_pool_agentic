import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { after, afterEach, before, beforeEach, describe, test } from 'node:test';
import type { Pool } from '../src/db/pool.ts';
import { verifyChain } from '../src/events.ts';
import { branchExists, git } from '../src/git.ts';
import { handleDev } from '../src/handlers/dev.ts';
import type { Subject } from '../src/handlers/followups.ts';
import { handleReview } from '../src/handlers/review.ts';
import { decide } from '../src/guard/policy.ts';
import { FakeProvider, VALID_ENVELOPE } from '../src/provider/fake.ts';
import type { RunRequest } from '../src/provider/types.ts';
import { claimNext, getWorkItem, listItems, submit, type WorkItem } from '../src/queue.ts';
import { openTestPool, resetTables } from './helpers/db.ts';
import { context, devEnvelope, FIXED_SLUGIFY, makeProject, type TestProject } from './helpers/project.ts';

let pool: Pool;
let project: TestProject;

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

const fixingAgent = () =>
  new FakeProvider((request: RunRequest) => {
    fs.writeFileSync(path.join(request.cwd, 'src', 'slugify.js'), FIXED_SLUGIFY);
    return { envelope: { ...VALID_ENVELOPE, validation: 'pass', summary: 'fixed slugify' } };
  });

async function claimAndRun(pools: string[], provider: FakeProvider): Promise<WorkItem> {
  const claimed = await claimNext(pool, { workerId: 'test-worker', capabilities: ['provider:anthropic', 'git'], pools, ttlSeconds: 120, now: new Date() });
  assert.ok(claimed, `nothing to claim in ${pools.join(',')}`);
  const handler = claimed.item.type === 'review' ? handleReview : handleDev;
  await handler(context(pool, provider, project.dataDir), claimed.item, claimed.lease);
  return (await getWorkItem(pool, claimed.item.id))!;
}

const childOf = async (id: string) => (await listItems(pool, { rootId: id })).filter((i) => i.parentId === id);

describe('dev items', () => {
  test('a passing change is committed on the item branch and handed to review', async () => {
    await submit(pool, devEnvelope('WI-1'), new Date());
    const provider = fixingAgent();
    const done = await claimAndRun(['dev'], provider);

    assert.equal(done.status, 'completed');
    assert.equal(done.verdict, 'PASSED');
    assert.equal(done.branch, 'wp/WI-1');
    assert.ok(branchExists(project.repo, 'wp/WI-1'));
    assert.match(git(project.repo, 'log', '-1', '--format=%s', 'wp/WI-1'), /^WI-1: /);
    assert.equal(git(project.repo, 'rev-parse', 'main'), git(project.repo, 'rev-list', '--max-parents=0', 'main'), 'main is untouched');

    const request = provider.requests[0]!;
    assert.equal(request.isolation, 'harness-only');
    assert.deepEqual(request.guard?.writeAllow, ['src/**']);
    assert.deepEqual(request.guard?.commands, ['node --test']);
    assert.ok(request.allowedTools.includes('PowerShell(node --test)'));
    assert.ok(!request.allowedTools.some((t) => t === 'Edit' || t === 'Write'), 'no path-less write rule (WP-ADR-015)');

    const [review] = await childOf('WI-1');
    assert.equal(review?.type, 'review');
    const subject = review?.envelope.subject as Subject;
    assert.equal(subject.commit, git(project.repo, 'rev-parse', 'wp/WI-1'));
    assert.match(subject.diff_sha256, /^[0-9a-f]{64}$/);
    assert.deepEqual(await verifyChain(pool), { ok: true, events: (await pool.query('SELECT count(*)::int AS n FROM events')).rows[0].n });
  });

  test('a change that does not pass the harness checks goes to rework with the check output', async () => {
    await submit(pool, devEnvelope('WI-1'), new Date());
    const lazyAgent = new FakeProvider((request) => {
      fs.appendFileSync(path.join(request.cwd, 'src', 'slugify.js'), '// looked at it\n');
      return { envelope: { ...VALID_ENVELOPE, validation: 'pass' } };
    });
    const done = await claimAndRun(['dev'], lazyAgent);
    assert.equal(done.verdict, 'FAILED');
    assert.ok(!branchExists(project.repo, 'wp/WI-1') || git(project.repo, 'rev-parse', 'wp/WI-1') === git(project.repo, 'rev-parse', 'main'), 'nothing committed');

    const [rework] = await childOf('WI-1');
    assert.equal(rework?.type, 'rework');
    assert.equal(rework?.pool, 'dev');
    const findings = rework?.envelope.prior_findings as string[];
    assert.ok(findings.some((f) => f.includes('check "node --test" exited with 1')));
    assert.ok(findings.some((f) => f.includes('Output of `node --test`')));
  });

  test('a file changed outside the scope fails the item even when the checks pass', async () => {
    await submit(pool, devEnvelope('WI-1'), new Date());
    const sneakyAgent = new FakeProvider((request) => {
      fs.writeFileSync(path.join(request.cwd, 'src', 'slugify.js'), FIXED_SLUGIFY);
      fs.appendFileSync(path.join(request.cwd, 'test', 'money.test.js'), '// touched\n');
      return {};
    });
    const done = await claimAndRun(['dev'], sneakyAgent);
    assert.equal(done.verdict, 'FAILED');
    const [rework] = await childOf('WI-1');
    assert.ok((rework?.envelope.prior_findings as string[]).some((f) => f.includes('test/money.test.js')));
  });

  test('a change that cancels out against its base goes to the person, not to review', async () => {
    // main gets a working slugify, then a branch adds an accidental change that the agent reverts.
    fs.writeFileSync(path.join(project.repo, 'src', 'slugify.js'), FIXED_SLUGIFY);
    git(project.repo, 'commit', '-q', '-am', 'fix slugify');
    const base = git(project.repo, 'rev-parse', 'main');
    const original = fs.readFileSync(path.join(project.repo, 'src', 'money.js'), 'utf8');
    git(project.repo, 'checkout', '-q', '-b', 'accident');
    fs.appendFileSync(path.join(project.repo, 'src', 'money.js'), '// accidental\n');
    git(project.repo, 'commit', '-q', '-am', 'accident');
    git(project.repo, 'checkout', '-q', 'main');

    await submit(pool, { ...devEnvelope('WI-1'), type: 'rework', base_ref: 'accident', base_sha: base }, new Date());
    const reverting = new FakeProvider((request) => {
      fs.writeFileSync(path.join(request.cwd, 'src', 'money.js'), original);
      return { envelope: { ...VALID_ENVELOPE, validation: 'pass' } };
    });
    const done = await claimAndRun(['dev'], reverting);
    assert.equal(done.verdict, 'PASSED');
    const [next] = await childOf('WI-1');
    assert.equal(next?.type, 'approval');
    assert.match(String(next?.envelope.note), /cancels out/);
  });

  test('after two failed reworks the chain goes to the person instead of looping', async () => {
    await submit(pool, devEnvelope('WI-1'), new Date());
    const doNothing = new FakeProvider(() => ({}));
    for (let attempt = 0; attempt < 3; attempt++) await claimAndRun(['dev'], doNothing);
    const chain = await listItems(pool, { rootId: 'WI-1' });
    assert.deepEqual(chain.map((i) => i.type), ['dev', 'rework', 'rework', 'approval']);
    assert.equal(chain[3]?.pool, 'human');
    assert.match(String(chain[3]?.envelope.note), /Tie-break/);
  });
});

describe('review items', () => {
  async function passedDev(): Promise<WorkItem> {
    await submit(pool, devEnvelope('WI-1'), new Date());
    await claimAndRun(['dev'], fixingAgent());
    return (await childOf('WI-1'))[0]!;
  }

  test('the reviewer gets the diff, cannot write and may run only the item checks; a pass without a QA profile goes to approval', async () => {
    const review = await passedDev();
    const reviewer = new FakeProvider(() => ({ envelope: { ...VALID_ENVELOPE, validation: 'pass' } }));
    const done = await claimAndRun(['review'], reviewer);
    assert.equal(done.verdict, 'PASSED');

    const request = reviewer.requests[0]!;
    assert.deepEqual(request.guard?.writeAllow, []);
    assert.deepEqual(request.guard?.commands, ['node --test'], 'the checks of the item, nothing else (WP-ADR-018)');
    assert.deepEqual(request.allowedTools, ['Read', 'Glob', 'Grep', 'Bash(node --test)', 'PowerShell(node --test)']);
    assert.ok(!request.allowedTools.some((t) => t === 'Edit' || t === 'Write'));
    assert.match(request.prompt, /You may run `node --test` yourself/);
    assert.match(request.prompt, /```diff[\s\S]*slugify/);

    // The calls real reviewers attempted in the demo of 2026-12-09, against the new review policy.
    const policy = { version: 1 as const, ...request.guard!, logPath: '' };
    const attempt = (command: string) => decide(policy, { tool_name: 'PowerShell', tool_input: { command }, cwd: request.cwd }).rule;
    assert.equal(attempt('node --test'), 'listed-command', 'denied in the demo as command-not-listed; allowed now');
    assert.equal(attempt(`node -e "import('./src/slugify.js').then(m => console.log(m.slugify('Hello World')))"`), 'compound-command');
    assert.equal(attempt('git show --stat HEAD; git show 42e677f; cat src/slugify.js'), 'compound-command');
    assert.equal(attempt('git show HEAD'), 'command-not-listed');
    assert.equal(decide(policy, { tool_name: 'Write', tool_input: { file_path: 'src/x.js' }, cwd: request.cwd }).decision, 'deny', 'still no writes');
    assert.ok(!fs.existsSync(request.cwd), 'the review worktree is removed when the review ends');

    const [approval] = await childOf(review.id);
    assert.equal(approval?.type, 'approval');
    assert.equal((approval?.envelope.subject as Subject).commit, (review.envelope.subject as Subject).commit);
  });

  test('a failed review sends the findings, verbatim, to a rework on top of the reviewed commit', async () => {
    const review = await passedDev();
    const reviewer = new FakeProvider(() => ({
      envelope: { ...VALID_ENVELOPE, validation: 'fail', findings: [{ severity: 'medium', location: 'src/slugify.js:2', description: 'Leading digits are dropped.' }] },
    }));
    await claimAndRun(['review'], reviewer);
    const [rework] = await childOf(review.id);
    assert.equal(rework?.type, 'rework');
    assert.deepEqual(rework?.envelope.prior_findings, ['[medium] src/slugify.js:2: Leading digits are dropped.']);
    assert.equal(rework?.envelope.base_ref, (review.envelope.subject as Subject).commit);
    assert.equal(rework?.envelope.base_sha, (review.envelope.subject as Subject).base);
  });
});

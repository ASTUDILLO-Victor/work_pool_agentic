import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { after, afterEach, before, beforeEach, describe, test } from 'node:test';
import { decideApproval } from '../src/approvals.ts';
import type { Pool } from '../src/db/pool.ts';
import { deliveryProblem, queueDelivery, safeText, verifyDelivery, withoutCredentials } from '../src/delivery.ts';
import { verifyChain } from '../src/events.ts';
import { diffText, fileAt, git, sha256 } from '../src/git.ts';
import { handleDelivery } from '../src/handlers/delivery.ts';
import { approvalItem, deliveryOf, qaItem, reworkItem, type Delivery, type Subject } from '../src/handlers/followups.ts';
import { requireProject, upsertProject, type ProjectProfile } from '../src/projects.ts';
import { FakeProvider } from '../src/provider/fake.ts';
import { upsertResource } from '../src/qa/resources.ts';
import { claimNext, getWorkItem, listItems, submit, type Check, type WorkItem, type WorkItemEnvelope } from '../src/queue.ts';
import { syncMirror, type Upstream } from '../src/upstream.ts';
import { openTestPool, resetTables } from './helpers/db.ts';
import { context, makeProject, type TestProject } from './helpers/project.ts';

// The team's GitLab is a bare repository; the developer's copy is a clone of it, read only through its
// remote-tracking refs; the harness clone is the project repository, whose main mirrors that copy.
interface Team {
  bare: string;
  copy: string;
  upstream: Upstream;
}

let pool: Pool;
let project: TestProject;
let team: Team;
const person = { kind: 'human' as const, id: 'owner' };

// Fails only when the team's src/team.js meets the harness change: passes on each side alone.
const GUARD: Check = {
  command: 'node',
  args: ['-e', "const fs = process.getBuiltinModule('fs'); if (fs.existsSync('src/team.js') && fs.readFileSync('src/money.js', 'utf8').includes('harness change')) process.exit(1);"],
};

function makeTeam(at?: string): Team {
  const bare = path.join(project.dir, 'team.git');
  git(project.dir, 'clone', '-q', '--bare', project.repo, bare);
  if (at) git(bare, 'update-ref', 'refs/heads/main', at);
  // A local bare repository refuses push options unless told to accept them, as GitLab does.
  git(bare, 'config', 'receive.advertisePushOptions', 'true');
  const copy = path.join(project.dir, 'copy');
  git(project.dir, 'clone', '-q', bare, copy);
  return { bare, copy, upstream: { source: copy, ref: 'refs/remotes/origin/main' } };
}

/**
 * The project gets its upstream. With `teamAt`, the team's main is that older commit, as when local
 * merges from before WP-ADR-032 never reached GitLab: the mirror replaces the local main, tagging it.
 */
async function mirrored(overrides: Partial<ProjectProfile> = {}, teamAt?: string): Promise<void> {
  team = makeTeam(teamAt);
  await upsertProject(pool, 'demo', { ...project.profile, dev: { ...project.profile.dev, checks: [GUARD] }, upstream: team.upstream, ...overrides }, new Date());
  if (teamAt) syncMirror(project.repo, team.upstream, 'main', { resetTag: 'harness/pre-mirror-test' });
}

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

type Edits = Record<string, string | ((old: string) => string)>;

function write(root: string, edits: Edits): void {
  for (const [file, content] of Object.entries(edits)) {
    const full = path.join(root, file);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    const old = fs.existsSync(full) ? fs.readFileSync(full, 'utf8') : '';
    fs.writeFileSync(full, typeof content === 'function' ? content(old) : content);
  }
}

/** A commit of the harness on a branch of its clone, starting at `from`. */
function commitOn(branch: string, from: string, edits: Edits, message: string): string {
  git(project.repo, 'checkout', '-q', '-B', branch, from);
  write(project.repo, edits);
  git(project.repo, 'add', '-A');
  git(project.repo, 'commit', '-q', '-m', message);
  const sha = git(project.repo, 'rev-parse', 'HEAD');
  git(project.repo, 'checkout', '-q', 'main');
  return sha;
}

/** The team pushes a commit to GitLab; by default the harness mirror then catches up. */
function teamCommits(edits: Edits, message: string, options: { sync?: boolean } = {}): string {
  write(team.copy, edits);
  git(team.copy, 'add', '-A');
  git(team.copy, 'commit', '-q', '-m', message);
  git(team.copy, 'push', '-q', 'origin', 'main');
  if (options.sync !== false) syncMirror(project.repo, team.upstream, 'main');
  return git(team.copy, 'rev-parse', 'HEAD');
}

const HARNESS_CHANGE: Edits = {
  'src/money.js': (old) => old.replace('rounding half away from zero.', 'rounding half away from zero (harness change).'),
  'openspec/changes/clearer-money/proposal.md': '# Clearer money\n',
};

function subjectOf(branch: string, base: string, commit: string): Subject {
  return { repo: project.repo, branch, base, commit, diff_sha256: sha256(diffText(project.repo, base, commit)) };
}

function approvalEnvelope(id: string, subject: Subject | null, extra: Partial<WorkItemEnvelope> = {}): WorkItemEnvelope {
  return {
    id,
    type: 'approval',
    pool: 'human',
    project_id: 'demo',
    risk: 'R1',
    idempotency_key: `demo:approval:${id}`,
    goal: 'Make the "money" docs clearer',
    inputs: [{ kind: 'commit', ...(subject ?? {}) }],
    scope: { allow: ['src/**'] },
    deliverable: { kind: 'verdict' },
    budget: { minutes_max: 60, on_exceed: 'escalate' },
    subject,
    note: 'QA passed: 3/3 tests passed.',
    ...extra,
  };
}

/** An approved change: branch wp/<id> from main, then the person's approval. */
async function approvedChange(id: string, edits: Edits = HARNESS_CHANGE) {
  const base = git(project.repo, 'rev-parse', 'main');
  const commit = commitOn(`wp/${id}`, base, edits, `${id}: make the money docs clearer`);
  await submit(pool, approvalEnvelope(id, subjectOf(`wp/${id}`, base, commit)), new Date());
  return { base, commit };
}

async function runDelivery(): Promise<{ item: WorkItem; next: WorkItem }> {
  const claimed = await claimNext(pool, { workerId: 'test-worker', capabilities: ['git'], pools: ['delivery'], ttlSeconds: 120, now: new Date() });
  assert.ok(claimed, 'a delivery is queued');
  await handleDelivery(context(pool, new FakeProvider(), project.dataDir), claimed.item, claimed.lease);
  const item = (await getWorkItem(pool, claimed.item.id))!;
  const next = (await listItems(pool, { rootId: item.id })).find((i) => i.parentId === item.id);
  assert.ok(next, 'the delivery handed off');
  return { item, next };
}

describe('delivery to a team branch (WP-ADR-032)', () => {
  test('approving queues the delivery, which replays the chain on the moved base without openspec and asks for the push', async () => {
    await mirrored();
    const change = await approvedChange('AP-1');
    const base = teamCommits({ 'TEAM.md': 'team notes\n' }, 'team: add notes');
    const ahead = teamCommits({ 'TEAM.md': 'team notes, v2\n' }, 'team: more notes', { sync: false });
    const result = await decideApproval(pool, 'AP-1', 'approved', person, undefined, new Date());

    assert.equal(result.mergeCommand, null);
    assert.equal(result.push, null);
    assert.equal(result.queued.length, 1);
    assert.match(result.queued[0]!.description, /^delivery to main/);
    const queued = (await getWorkItem(pool, result.queued[0]!.id))!;
    assert.deepEqual([queued.type, queued.pool], ['delivery', 'delivery']);
    assert.deepEqual(queued.envelope.delivers, { approval_id: 'AP-1', commit: change.commit, chain_base: change.base, queued_on: base });
    assert.equal(git(project.repo, 'rev-parse', 'main'), base, 'nothing merged into the mirror');

    const { item, next } = await runDelivery();
    assert.equal(item.verdict, 'PASSED');
    assert.equal(item.branch, `harness/${item.id}`);
    assert.equal(next.type, 'approval', 'no QA profile: straight to the push approval');
    const delivery = deliveryOf(next)!;
    const subject = next.envelope.subject as Subject;
    assert.equal(delivery.branch, item.branch);
    assert.equal(delivery.base, base);
    assert.equal(delivery.push_url, team.bare.replace(/\\/g, '/'));
    assert.equal(delivery.upstream_ahead, ahead, 'the team branch moved past the mirror');
    assert.deepEqual(delivery.replayed.map((r) => r.from), [change.commit]);

    const repo = project.repo;
    assert.equal(git(repo, 'rev-parse', `${subject.commit}^`), base, 'one commit on top of the new base');
    assert.equal(git(repo, 'log', '-1', '--format=%s', subject.commit), 'AP-1: make the money docs clearer', 'the message is kept');
    assert.equal(git(repo, 'ls-tree', '-r', '--name-only', subject.commit, 'openspec'), '', 'OpenSpec stays in the harness');
    assert.match(fileAt(repo, subject.commit, 'src/money.js')!, /harness change/);
    assert.equal(fileAt(repo, subject.commit, 'TEAM.md'), 'team notes');
    assert.equal(fs.existsSync(path.join(project.dataDir, 'workspaces', item.id)), false, 'the worktree is gone, the branch stays');
    assert.equal((await verifyChain(pool)).ok, true);
  });

  test('approving the push gives the exact command, and verify reads what was pushed', async () => {
    await mirrored();
    await approvedChange('AP-1');
    teamCommits({ 'TEAM.md': 'team notes\n' }, 'team: add notes');
    await decideApproval(pool, 'AP-1', 'approved', person, undefined, new Date());
    const { next } = await runDelivery();
    const subject = next.envelope.subject as Subject;
    const branch = deliveryOf(next)!.branch;

    const decided = await decideApproval(pool, next.id, 'approved', person, undefined, new Date());
    assert.equal(decided.mergeCommand, null);
    assert.deepEqual(decided.queued, [], 'a push approval queues nothing more');
    const push = decided.push!;
    assert.ok(push.args.includes(`${subject.commit}:refs/heads/${branch}`), 'the approved commit, not a branch name');
    for (const option of ['merge_request.create', 'merge_request.draft', 'merge_request.target=main']) assert.ok(push.args.includes(option), option);
    assert.ok(push.args.includes('merge_request.title=Make the money docs clearer'), 'quotes are taken out of the title');
    assert.match(push.line, /^git -C \S+ push \S+ [0-9a-f]{40}:refs\/heads\/harness\/WI-\S+ -o merge_request\.create -o merge_request\.draft /);
    assert.ok(!push.line.includes('\\'), 'forward slashes only');

    assert.equal((await verifyDelivery(pool, next.id, new Date(), person)).outcome, 'absent');
    execFileSync('git', push.args, { stdio: 'ignore' }); // what the person runs
    assert.equal((await verifyDelivery(pool, next.id, new Date(), person)).outcome, 'absent', 'the copy does not see it before it fetches');
    git(team.copy, 'fetch', '-q', 'origin');
    const pushed = await verifyDelivery(pool, next.id, new Date(), person);
    assert.equal(pushed.outcome, 'pushed');
    assert.equal(pushed.ref, `refs/remotes/origin/${branch}`);

    git(project.repo, 'push', '-q', '-f', team.bare, `main:refs/heads/${branch}`);
    git(team.copy, 'fetch', '-q', 'origin');
    const flagged = await verifyDelivery(pool, next.id, new Date(), person);
    assert.equal(flagged.outcome, 'mismatch');
    const { rows } = await pool.query("SELECT type FROM events WHERE type LIKE 'delivery.%' ORDER BY seq");
    assert.deepEqual(rows.map((r) => r.type), ['delivery.verified', 'delivery.flagged']);
  });

  test('a conflict with the new base goes back to dev, on the new base, with the approved diff', async () => {
    await mirrored();
    await approvedChange('AP-1');
    const base = teamCommits({ 'src/money.js': (old) => old.replace('rounding half away from zero.', 'rounding half to even (team).') }, 'team: change rounding docs');
    await decideApproval(pool, 'AP-1', 'approved', person, undefined, new Date());

    const { item, next } = await runDelivery();
    assert.equal(item.verdict, 'FAILED');
    assert.equal(next.type, 'rework');
    assert.equal(next.envelope.base_ref, base);
    assert.equal(next.envelope.base_sha, base);
    assert.deepEqual(next.envelope.checks, [GUARD]);
    const findings = next.envelope.prior_findings as string[];
    assert.match(findings[0]!, /does not apply on main at [0-9a-f]{12}: commit [0-9a-f]{12} conflicts in src\/money\.js/);
    assert.match(findings[1]!, /harness change/);
    assert.ok(!findings[1]!.includes('openspec'), 'the diff shown is the one that would be delivered');
    assert.equal(deliveryOf(next), null, 'a rework is a new change, not the delivery');
  });

  test('a check that fails on the new base goes back to dev from the replayed commit', async () => {
    await mirrored();
    await approvedChange('AP-1');
    const base = teamCommits({ 'src/team.js': 'export const team = true;\n' }, 'team: add team.js');
    await decideApproval(pool, 'AP-1', 'approved', person, undefined, new Date());

    const { item, next } = await runDelivery();
    assert.equal(item.verdict, 'FAILED');
    assert.equal(next.type, 'rework');
    assert.equal(git(project.repo, 'rev-parse', `${String(next.envelope.base_ref)}^`), base, 'the rework starts from the replayed change');
    assert.equal(next.envelope.base_sha, base);
    assert.match((next.envelope.prior_findings as string[])[0]!, /fails on the delivery/);
  });

  test('a change built on an approved change the team lacks waits for it, then is delivered on the newer base', async () => {
    // Before WP-ADR-032: A was merged into the local main, and B was built on top of it.
    const base0 = git(project.repo, 'rev-parse', 'main');
    const changeA: Edits = { 'src/money.js': (old) => old.replace('rounding half away from zero.', 'rounding half away from zero (change A).') };
    await approvedChange('AP-A', changeA);
    await decideApproval(pool, 'AP-A', 'approved', person, undefined, new Date());
    git(project.repo, 'merge', '-q', '--no-ff', '-m', 'merge AP-A', 'wp/AP-A');
    const b = await approvedChange('AP-B', { 'src/money.js': (old) => old.replace('(change A).', '(change A, then B).') });
    await decideApproval(pool, 'AP-B', 'approved', person, undefined, new Date());
    await mirrored({}, base0);

    await queueDelivery(pool, 'AP-B', new Date(), person);
    const first = await runDelivery();
    assert.equal(first.item.verdict, 'BLOCKED');
    assert.equal(first.item.status, 'blocked');
    assert.equal(first.next.type, 'approval', 'the person is told, no rework is queued');
    assert.match(String(first.next.envelope.note), /conflicts in src\/money\.js/);
    assert.match(String(first.next.envelope.note), /built on approved changes that main does not have yet: AP-A\. .*deliver AP-B$/);
    assert.equal(git(project.repo, 'branch', '--list', `harness/${first.item.id}`), '', 'nothing to push, no branch');

    // A reaches the team, the mirror catches up, and B goes through on the newer base.
    teamCommits(changeA, 'team: merge AP-A');
    const again = await queueDelivery(pool, 'AP-B', new Date(), person);
    assert.equal(again.created, true);
    const second = await runDelivery();
    assert.equal(second.item.verdict, 'PASSED');
    assert.deepEqual(deliveryOf(second.next)!.replayed.map((r) => r.from), [b.commit]);
    assert.match(fileAt(project.repo, (second.next.envelope.subject as Subject).commit, 'src/money.js')!, /\(change A, then B\)/);
  });

  test('a change the team already has is not delivered again', async () => {
    await mirrored();
    await approvedChange('AP-1');
    teamCommits({ 'src/money.js': HARNESS_CHANGE['src/money.js']! }, 'team: same docs change');
    await decideApproval(pool, 'AP-1', 'approved', person, undefined, new Date());

    const { item, next } = await runDelivery();
    assert.equal(item.verdict, 'PASSED');
    assert.equal(next.type, 'approval');
    assert.equal(next.envelope.subject, null);
    assert.match(String(next.envelope.note), /Nothing to deliver/);
    assert.equal(git(project.repo, 'branch', '--list', `harness/${item.id}`), '', 'no empty delivery branch');
  });

  test('with a QA profile the delivery goes to QA, which hands it to its approval', async () => {
    const qa = { suite: { kind: 'node-test' as const, repo: 'unused', ref: 'pinned' }, environment: { resourceId: 'qa-demo', composeFile: 'compose.qa.yaml', port: 1, readyPath: '/', versionPath: '/version', readyTimeoutSeconds: 1 } };
    await upsertResource(pool, { id: 'qa-demo', projectId: 'demo', url: 'http://fake', baselineSha: null }, new Date());
    await mirrored({ qa });
    await approvedChange('AP-1');
    await decideApproval(pool, 'AP-1', 'approved', person, undefined, new Date());

    const { next } = await runDelivery();
    assert.equal(next.type, 'qa');
    assert.equal(next.resourceId, 'qa-demo');
    assert.deepEqual(next.envelope.checks, [GUARD]);
    assert.equal((next.envelope.subject as Subject).branch, deliveryOf(next)!.branch);
    const approval = approvalItem(next, next.envelope.subject as Subject, 'QA passed', new Date());
    assert.deepEqual(approval.delivery, next.envelope.delivery, 'the QA approval is the push approval');
  });

  test('deliver: a change approved before WP-ADR-032 is delivered once per base; others are refused', async () => {
    await approvedChange('AP-OLD');
    const old = await decideApproval(pool, 'AP-OLD', 'approved', person, undefined, new Date());
    assert.match(old.mergeCommand ?? '', /merge --no-ff wp\/AP-OLD$/, 'no upstream yet: the old way');
    await mirrored();

    const first = await queueDelivery(pool, 'AP-OLD', new Date(), person);
    assert.equal(first.created, true);
    const again = await queueDelivery(pool, 'AP-OLD', new Date(), person);
    assert.deepEqual({ id: again.id, created: again.created }, { id: first.id, created: false });

    await approvedChange('AP-NEW');
    await assert.rejects(queueDelivery(pool, 'AP-NEW', new Date(), person), /not decided yet/);
    await decideApproval(pool, 'AP-NEW', 'rejected', person, 'no', new Date());
    await assert.rejects(queueDelivery(pool, 'AP-NEW', new Date(), person), /rejected/);
  });

  test('the last item of a spec is delivered from where the spec started; earlier items are not', async () => {
    await mirrored();
    const base = git(project.repo, 'rev-parse', 'main');
    const spec = commitOn('wp/S', base, { 'openspec/changes/c/proposal.md': '# c\n' }, 'S: spec');
    const first = commitOn('wp/I1', spec, { 'src/money.js': (old) => `${old}// item 1\n` }, 'I1: item 1');
    const second = commitOn('wp/I2', first, { 'src/slugify.js': (old) => `${old}// item 2\n` }, 'I2: item 2');
    await submit(pool, approvalEnvelope('AP-S', subjectOf('wp/S', base, spec), { approves: 'spec', change: 'c', plan: null }), new Date());
    const task = (index: number) => ({ spec_task: { approval_id: 'AP-S', change: 'c', index, total: 2, tasks: [], scenarios: [] } });
    await submit(pool, approvalEnvelope('AP-I1', subjectOf('wp/I1', spec, first), task(0)), new Date());
    await submit(pool, approvalEnvelope('AP-I2', subjectOf('wp/I2', first, second), task(1)), new Date());
    teamCommits({ 'TEAM.md': 'team notes\n' }, 'team: add notes');

    const project_ = await requireProject(pool, 'demo');
    assert.match(deliveryProblem((await getWorkItem(pool, 'AP-I1'))!, project_) ?? '', /item 1 of 2 of the spec "c" is delivered with the last item/);
    const decided = await decideApproval(pool, 'AP-I2', 'approved', person, undefined, new Date());
    assert.equal(decided.queued.length, 1);

    const { next } = await runDelivery();
    const delivery = deliveryOf(next)!;
    assert.deepEqual(delivery.replayed.map((r) => r.from), [first, second], 'the spec commit carries only openspec/ and is dropped');
    const head = (next.envelope.subject as Subject).commit;
    assert.equal(git(project.repo, 'ls-tree', '-r', '--name-only', head, 'openspec'), '');
  });
});

describe('delivery helpers', () => {
  test('a printed push never carries credentials or shell syntax', () => {
    assert.equal(withoutCredentials('https://user:secret@gitlab.example.com/team/repo.git'), 'https://gitlab.example.com/team/repo.git');
    assert.equal(withoutCredentials('C:/team/repo'), 'C:/team/repo');
    assert.equal(safeText('Fix "plates" $HOME `x` 100%!\nnext', 200), 'Fix plates HOME x 100 next');
    assert.equal(safeText('a'.repeat(20), 10), 'aaaaaaa...');
  });

  test('a delivery travels to its QA and approval, never to a rework; QA keeps the checks for its rework', async () => {
    const delivery: Delivery = { approval_id: 'AP-1', branch: 'harness/D', target: 'main', base: 'b', push_url: 'u', title: 't', replayed: [], upstream_ahead: null };
    const subject: Subject = { repo: 'r', branch: 'harness/D', base: 'b', commit: 'c', diff_sha256: 'd' };
    const qaItemOfDelivery = { id: 'QA-1', projectId: 'demo', risk: 'R1', envelope: { ...approvalEnvelope('QA-1', subject), type: 'qa', delivery, checks: [GUARD] } } as unknown as WorkItem;
    assert.deepEqual(approvalItem(qaItemOfDelivery, subject, 'ok', new Date()).delivery, delivery);
    const rework = reworkItem(qaItemOfDelivery, ['QA failed'], { baseRef: 'c', baseSha: 'b' }, new Date());
    assert.equal(rework.delivery, undefined);
    assert.deepEqual(rework.checks, [GUARD]);

    const reviewItemOfChange = { id: 'RV-1', projectId: 'demo', risk: 'R1', envelope: { ...approvalEnvelope('RV-1', subject), type: 'review', checks: [GUARD] } } as unknown as WorkItem;
    const fakeProject = { id: 'demo', profile: { qa: { environment: { resourceId: 'qa-demo' } } } } as unknown as Parameters<typeof qaItem>[1];
    assert.deepEqual(qaItem(reviewItemOfChange, fakeProject, subject, new Date()).checks, [GUARD], 'a QA failure after review can be admitted as a rework');
  });
});

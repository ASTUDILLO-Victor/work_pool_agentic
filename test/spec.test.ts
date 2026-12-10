// The spec pool (WP-ADR-028): from a one-line request to an approved OpenSpec change whose dev items
// run one after another, each approved by a person before the next starts.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { after, afterEach, before, beforeEach, describe, test } from 'node:test';
import { decideApproval } from '../src/approvals.ts';
import type { Pool } from '../src/db/pool.ts';
import { verifyChain, type Actor } from '../src/events.ts';
import { commitAll, diffText, git, sha256 } from '../src/git.ts';
import { handleDev } from '../src/handlers/dev.ts';
import { approvalItem, specApprovalItem, specRetryItem, type SpecTask, type Subject } from '../src/handlers/followups.ts';
import { devPrompt, reviewPrompt, specPrompt } from '../src/handlers/prompts.ts';
import { handleSpec } from '../src/handlers/spec.ts';
import { deriveSpecVerdict } from '../src/handlers/verdicts.ts';
import type { ResultEnvelope } from '../src/provider/envelope.ts';
import { FakeProvider, VALID_ENVELOPE } from '../src/provider/fake.ts';
import type { RunRequest } from '../src/provider/types.ts';
import { claimNext, getWorkItem, listItems, submit, type WorkItem, type WorkItemEnvelope } from '../src/queue.ts';
import { locateOpenSpec, OPENSPEC_ENV, parseScenarios, parseTasks } from '../src/spec/openspec.ts';
import { changeNameFrom, checkPlan, isChangeName, PLAN_FILE, raiseRisks, riskTerms, scopeProblem, type SpecPlan } from '../src/spec/plan.ts';
import { envelope as baseEnvelope, openTestPool, resetTables } from './helpers/db.ts';
import { context, FIXED_SLUGIFY, makeProject, type TestProject } from './helpers/project.ts';

const CHANGE = 'slugify-accents';
const PROPOSAL = [
  '## Why', '', 'slugify keeps accents and repeated separators.', '',
  '## What Changes', '', '- Remove accents and collapse separators.', '',
  '## Capabilities', '', '### New Capabilities', '- `slugify`: URL slugs from titles', '',
  '## Impact', '', 'src/slugify.js', '',
].join('\n');
const TASKS = ['## 1. Slugify', '', '- [ ] 1.1 Remove accents', '- [x] 1.2 Collapse separators and trim hyphens', ''].join('\n');
const SPEC = [
  '## ADDED Requirements', '',
  '### Requirement: Accents removed', '', 'slugify SHALL turn accented letters into plain ones.', '',
  '#### Scenario: Accented title', '', '- **WHEN** slugify("Árbol") is called', '- **THEN** it returns "arbol"', '',
  '### Requirement: Single separators', '', 'slugify SHALL separate words with single hyphens.', '',
  '#### Scenario: Repeated spaces', '', '- **WHEN** slugify("a  b") is called', '- **THEN** it returns "a-b"', '',
].join('\n');
const PLAN: SpecPlan = {
  items: [
    { tasks: ['1.1'], goal: 'Remove accents in slugify', allow: ['src/slugify.js'], risk: 'R1', scenarios: ['Accented title'] },
    { tasks: ['1.2'], goal: 'Collapse separators in slugify', allow: ['src/**'], risk: 'R1', scenarios: ['Repeated spaces'] },
  ],
};

const tasks = parseTasks(TASKS);
const scenarios = parseScenarios(SPEC, 'specs/slugify/spec.md');
const planContext = { tasks, scenarios, scopeAllow: ['src/**'], scopeDeny: ['src/middlewares/**', 'test/**'] };

describe('reading an OpenSpec change', () => {
  test('tasks are the checkbox lines, done or not', () => {
    assert.deepEqual(tasks, [{ id: '1.1', text: 'Remove accents' }, { id: '1.2', text: 'Collapse separators and trim hyphens' }]);
  });

  test('a scenario is its heading and lines up to the next heading', () => {
    assert.deepEqual(scenarios.map((s) => s.name), ['Accented title', 'Repeated spaces']);
    assert.equal(scenarios[0]!.text, '#### Scenario: Accented title\n\n- **WHEN** slugify("Árbol") is called\n- **THEN** it returns "arbol"');
    assert.equal(scenarios[0]!.file, 'specs/slugify/spec.md');
  });
});

describe('the plan', () => {
  test('a plan that covers every task and scenario inside the scope passes as it is', () => {
    assert.deepEqual(checkPlan(PLAN, planContext), { plan: PLAN, problems: [] });
  });

  test('every task in exactly one item, every scenario in at least one, nothing unknown', () => {
    const { plan, problems } = checkPlan({
      items: [
        { tasks: ['1.1', '9.9'], goal: 'A', allow: ['src/a.js'], risk: 'R1', scenarios: ['Accented title', 'Nope'] },
        { tasks: ['1.1'], goal: 'B', allow: ['src/b.js'], risk: 'R1', scenarios: ['Accented title'], owner: 'me' },
      ],
    }, planContext);
    assert.equal(plan, null);
    assert.deepEqual(problems, [
      'item 1 names task 9.9, which tasks.md does not have',
      'item 1 names the scenario "Nope", which the specification does not have',
      'item 2 has an unexpected field "owner"',
      'task 1.1 is in item 1 and in item 2',
      'task 1.2 of tasks.md is in no item',
      'the scenario "Repeated spaces" is in no item',
    ]);
  });

  test('the shape, the size and the goals are checked', () => {
    assert.deepEqual(checkPlan([], planContext).problems, [`${PLAN_FILE} must be a JSON object with an "items" list`]);
    const seven = Array.from({ length: 7 }, () => PLAN.items[0]!);
    assert.ok(checkPlan({ items: seven }, planContext).problems.includes('the plan has 7 items; at most 6'));
    const twoLines = checkPlan({ items: [{ ...PLAN.items[0]!, goal: 'one\ntwo', tasks: ['1.1', '1.2'], scenarios: ['Accented title', 'Repeated spaces'], risk: 'R9' }] }, planContext);
    assert.deepEqual(twoLines.problems, ['item 1: the goal must be one line of at most 200 characters', 'item 1: risk must be R0, R1, R2 or R3']);
    const twice = checkPlan(PLAN, { ...planContext, scenarios: [...scenarios, scenarios[0]!] });
    assert.deepEqual(twice.problems, ['the scenario name "Accented title" appears 2 times; scenario names must be unique']);
  });

  test('scope patterns stay inside the project scope and out of its closed zones', () => {
    const check = (pattern: string) => scopeProblem(pattern, ['src/**'], ['src/middlewares/**', 'test/**']);
    assert.equal(check('src/slugify.js'), null);
    assert.equal(check('src/helpers/**'), null);
    assert.equal(check('src/helpers/*.spec.ts'), null);
    assert.equal(check('src/**'), null, 'the closed zones below it stay closed when the item runs');
    assert.match(check('**/*.ts')!, /too broad/);
    assert.match(check('docs/readme.md')!, /outside the project scope/);
    assert.match(check('test/slugify.test.js')!, /outside the project scope/);
    assert.match(check('src/middlewares/auth/**')!, /closed zone/);
    assert.match(check('src/middlewares/index.ts')!, /closed zone/);
    assert.match(check('C:/repo/src/a.js')!, /absolute/);
    assert.match(check('src/../secrets.txt')!, /leaves the repository/);
  });

  test('an item that mentions an R3 term is raised to R3, whatever the language or accents', () => {
    assert.deepEqual(riskTerms('Validar el TOKEN de sesión y la migración'), ['migracion', 'token']);
    assert.deepEqual(riskTerms('Corregir el cálculo de fechas inválidas'), []);
    const { plan, raised } = raiseRisks({ items: [
      { ...PLAN.items[0]!, goal: 'Check the session token' },
      { ...PLAN.items[1]!, risk: 'R3', goal: 'Drop table logs' },
    ] }, [{ id: '1.1', text: 'Remove accents' }, { id: '1.2', text: 'Borrar los registros viejos' }]);
    assert.deepEqual(plan.items.map((i) => i.risk), ['R3', 'R3']);
    assert.deepEqual(raised, ['item 1 raised from R1 to R3: it mentions "token"'], 'an item already at R3 is left alone');
  });

  test('change names are kebab-case, without accents, short, and never reuse a taken one', () => {
    assert.equal(changeNameFrom('Rechazar fechas inválidas en fechasHelper', () => false), 'rechazar-fechas-invalidas-fechashelper');
    // The request of pilot 5: paths, small words and repeated words left out.
    assert.equal(
      changeNameFrom('Los helpers de src/helpers/fechasHelper.ts no distinguen una fecha inválida: getDiasDifByFechasHelper devuelve 0', () => false),
      'helpers-distinguen-fecha-invalida',
    );
    const long = changeNameFrom('Agregar validación de rangos de fechas para los reportes mensuales de inventario consolidado', () => false);
    assert.ok(long.length <= 50 && isChangeName(long), long);
    const taken = new Set(['fix-dates', 'fix-dates-2']);
    assert.equal(changeNameFrom('Fix dates!', (name) => taken.has(name)), 'fix-dates-3');
    assert.ok(!isChangeName('Fix_Dates') && !isChangeName('-a') && isChangeName('a-1'));
  });
});

describe('the spec verdict', () => {
  const passing = { runStatus: 'ok' as const, envelope: { ...VALID_ENVELOPE, validation: 'pass' as const }, outOfScope: [], missingFiles: [], validation: { passed: true, issues: [] }, planProblems: [] };

  test('passes only on facts the harness checked', () => {
    assert.deepEqual(deriveSpecVerdict(passing), { verdict: 'PASSED', status: 'completed', reasons: [] });
    const failed = deriveSpecVerdict({ ...passing, outOfScope: ['src/a.js'], missingFiles: ['tasks.md'], validation: { passed: false, issues: ['ERROR file: no deltas'] }, planProblems: ['task 1.2 of tasks.md is in no item'] });
    assert.equal(failed.verdict, 'FAILED');
    assert.deepEqual(failed.reasons, [
      'files written outside the change and the plan: src/a.js',
      'the change lacks tasks.md',
      'openspec validate --strict failed: ERROR file: no deltas',
      'plan: task 1.2 of tasks.md is in no item',
    ]);
  });

  test('a blocked agent goes to a person; a run that could not finish is infrastructure', () => {
    const blocked = deriveSpecVerdict({ ...passing, envelope: { ...VALID_ENVELOPE, status: 'blocked', limits: ['which date format?'] } });
    assert.deepEqual(blocked, { verdict: 'BLOCKED', status: 'blocked', reasons: ['the agent declared itself blocked', 'which date format?'] });
    assert.equal(deriveSpecVerdict({ ...passing, runStatus: 'usage_limit' }).verdict, 'INFRA_FAILURE');
    assert.equal(deriveSpecVerdict({ ...passing, envelope: { ...VALID_ENVELOPE, validation: 'not_verifiable' } }).verdict, 'PASSED_WITH_WARNINGS');
  });
});

describe('prompts with a specification', () => {
  const specTask: SpecTask = { approval_id: 'WI-A', change: CHANGE, index: 0, total: 2, tasks: ['1.1'], scenarios: [{ name: 'Accented title', text: scenarios[0]!.text }] };
  const item = (fields: Partial<WorkItemEnvelope>): WorkItem => {
    const envelope = baseEnvelope('WI-D', fields);
    return { id: envelope.id, type: envelope.type, pool: envelope.pool, projectId: 'demo', risk: 'R1', priority: 1, status: 'running', verdict: null, requires: [], attempts: 1, parentId: null, resourceId: null, branch: null, envelope, createdAt: new Date(), updatedAt: new Date() };
  };

  test('the developer and the reviewer get the scenarios literally', () => {
    const dev = devPrompt(item({ spec_task: specTask }));
    assert.ok(dev.includes(`task 1.1 of the OpenSpec change "${CHANGE}" (item 1 of 2)`));
    assert.ok(dev.includes('- **WHEN** slugify("Árbol") is called'));
    assert.ok(dev.includes('Never edit files under openspec/'));
    const review = reviewPrompt(item({ spec_task: specTask }), 'diff', ['node --test']);
    assert.ok(review.includes('Also (4): every acceptance scenario above holds'));
    assert.ok(review.includes('only if all four hold'));
    assert.ok(!reviewPrompt(item({}), 'diff', []).includes('(4)'), 'items without a specification keep the three criteria');
  });

  test('the spec agent gets the request, the rules of the plan and what a person asked to change', () => {
    const prompt = specPrompt(item({ type: 'spec', request: 'Make slugify drop accents', revision_notes: ['Split the work in two items'], previous_plan: PLAN }), {
      change: CHANGE, validateCommand: 'node openspec.js validate slugify-accents --strict --no-interactive', scopeAllow: ['src/**'], scopeDeny: ['test/**'], maxDiffLines: 400,
    });
    for (const expected of [
      'Request: Make slugify drop accents',
      `openspec/changes/${CHANGE}/`,
      `Then write ${PLAN_FILE} in the repository root`,
      'inside src/** and never inside test/**',
      'over 400 lines added or removed',
      '- Split the work in two items',
      JSON.stringify(PLAN),
      '`node openspec.js validate slugify-accents --strict --no-interactive`',
    ]) assert.ok(prompt.includes(expected), expected);
  });
});

// Flows against a real database: a throwaway repository and the fake provider.
let pool: Pool;
let project: TestProject;
const owner: Actor = { kind: 'human', id: 'owner' };

function specEnvelope(id: string): WorkItemEnvelope {
  return {
    id,
    type: 'spec',
    pool: 'spec',
    project_id: 'demo',
    risk: 'R0',
    idempotency_key: `demo:spec:${id}`,
    goal: 'Make slugify drop accents and repeated separators',
    inputs: [{ kind: 'request', text: 'Make slugify drop accents and repeated separators' }],
    scope: { allow: [`openspec/changes/${CHANGE}/**`, PLAN_FILE] },
    requires: ['provider:anthropic', 'git'],
    deliverable: { kind: 'spec' },
    budget: { minutes_max: 10, on_exceed: 'abort' },
    change: CHANGE,
    request: 'Make slugify drop accents and repeated separators',
  };
}

/** What a spec agent writes: the change files and the plan. */
function writeSpec(root: string, plan: unknown = PLAN, spec = SPEC): void {
  const dir = path.join(root, 'openspec', 'changes', CHANGE);
  fs.mkdirSync(path.join(dir, 'specs', 'slugify'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'proposal.md'), PROPOSAL);
  fs.writeFileSync(path.join(dir, 'tasks.md'), TASKS);
  fs.writeFileSync(path.join(dir, 'specs', 'slugify', 'spec.md'), spec);
  fs.writeFileSync(path.join(root, PLAN_FILE), JSON.stringify(plan));
}

const agent = (work: (request: RunRequest) => void, envelope: ResultEnvelope = { ...VALID_ENVELOPE, validation: 'pass' }) =>
  new FakeProvider((request) => {
    work(request);
    return { envelope };
  });

async function claimAndRun(pools: string[], provider: FakeProvider): Promise<WorkItem> {
  const claimed = await claimNext(pool, { workerId: 'test-worker', capabilities: ['provider:anthropic', 'git'], pools, ttlSeconds: 120, now: new Date() });
  assert.ok(claimed, `nothing to claim in ${pools.join(',')}`);
  const handler = claimed.item.type === 'spec' ? handleSpec : handleDev;
  await handler(context(pool, provider, project.dataDir), claimed.item, claimed.lease);
  return (await getWorkItem(pool, claimed.item.id))!;
}

const childOf = async (id: string) => (await listItems(pool, { rootId: id })).filter((i) => i.parentId === id);
const reasonsOf = async (id: string) =>
  ((await pool.query("SELECT payload FROM events WHERE type = 'work_item.completed' AND work_item_id = $1", [id])).rows[0].payload as { reasons: string[] }).reasons;

/**
 * An approval of a specification as the spec handler leaves it, made with git alone: the spec item,
 * its commit on wp/WI-S (with the metadata `openspec new change` writes) and the approval with the plan.
 */
async function specApproval(): Promise<WorkItem> {
  await submit(pool, specEnvelope('WI-S'), new Date());
  await pool.query("UPDATE work_items SET status = 'completed', verdict = 'PASSED' WHERE id = 'WI-S'");
  const dir = path.join(project.dir, 'spec-worktree');
  git(project.repo, 'worktree', 'add', '-q', '-b', 'wp/WI-S', dir, 'main');
  writeSpec(dir);
  fs.rmSync(path.join(dir, PLAN_FILE));
  fs.writeFileSync(path.join(dir, 'openspec', 'config.yaml'), 'schema: spec-driven\n');
  fs.writeFileSync(path.join(dir, 'openspec', 'changes', CHANGE, '.openspec.yaml'), 'schema: spec-driven\ncreated: 2026-12-10\n');
  const commit = commitAll(dir, `WI-S: spec ${CHANGE}`);
  git(project.repo, 'worktree', 'remove', '--force', dir);
  const base = git(project.repo, 'rev-parse', 'main');
  const subject: Subject = { repo: project.repo, branch: 'wp/WI-S', base, commit, diff_sha256: sha256(diffText(project.repo, base, commit)) };
  const envelope = specApprovalItem((await getWorkItem(pool, 'WI-S'))!, subject, `Spec "${CHANGE}"`, {
    plan: PLAN, scenarios: scenarios.map(({ name, text }) => ({ name, text })), raised: [], base: { ref: commit, sha: base },
  }, new Date());
  await submit(pool, envelope, new Date());
  return (await getWorkItem(pool, envelope.id))!;
}

function setUpFlows(): void {
  before(async () => {
    pool = await openTestPool();
  });
  after(async () => pool.end());
  beforeEach(async () => {
    await resetTables(pool);
    project = await makeProject(pool);
  });
  afterEach(() => project.cleanup());
}

const openSpec = await locateOpenSpec();

describe('spec items', { skip: openSpec ? false : 'the OpenSpec CLI is not installed' }, () => {
  setUpFlows();

  test('a passing spec is committed without the plan and waits for a person with its plan', async () => {
    await submit(pool, specEnvelope('WI-S'), new Date());
    const provider = agent((request) => writeSpec(request.cwd));
    const done = await claimAndRun(['spec'], provider);
    assert.equal(done.verdict, 'PASSED', (await reasonsOf('WI-S')).join('\n'));

    const files = git(project.repo, 'ls-tree', '-r', '--name-only', 'wp/WI-S').split('\n');
    for (const file of ['openspec/config.yaml', `openspec/changes/${CHANGE}/.openspec.yaml`, `openspec/changes/${CHANGE}/proposal.md`, `openspec/changes/${CHANGE}/tasks.md`, `openspec/changes/${CHANGE}/specs/slugify/spec.md`]) {
      assert.ok(files.includes(file), file);
    }
    assert.ok(!files.includes(PLAN_FILE), 'the plan never enters the repository');
    assert.equal(git(project.repo, 'rev-parse', 'main'), git(project.repo, 'rev-list', '--max-parents=0', 'main'), 'main is untouched');

    const request = provider.requests[0]!;
    assert.deepEqual(request.guard?.writeAllow, [`openspec/changes/${CHANGE}/**`, PLAN_FILE]);
    assert.equal(request.guard?.commands.length, 1);
    assert.match(request.guard!.commands[0]!, /^node \S+openspec\.js validate slugify-accents --strict --no-interactive$/);
    assert.ok(request.allowedTools.includes(`PowerShell(${request.guard!.commands[0]})`));
    assert.deepEqual(request.env, OPENSPEC_ENV, 'the agent runs OpenSpec without telemetry too');
    assert.ok(request.prompt.includes('Request: Make slugify drop accents and repeated separators'));

    const [approval] = await childOf('WI-S');
    assert.equal(approval?.type, 'approval');
    assert.equal(approval?.pool, 'human');
    assert.equal(approval?.envelope.approves, 'spec');
    assert.deepEqual(approval?.envelope.plan, PLAN);
    assert.deepEqual((approval?.envelope.scenarios as Array<{ name: string }>).map((s) => s.name), ['Accented title', 'Repeated spaces']);
    const subject = approval?.envelope.subject as Subject;
    assert.equal(subject.commit, git(project.repo, 'rev-parse', 'wp/WI-S'));
    assert.equal(subject.base, git(project.repo, 'rev-parse', 'main'));
    assert.match(String(approval?.envelope.note), /Spec "slugify-accents", 2 item\(s\): 1\. \[R1\] Remove accents in slugify .*spec show WI-S/);
    assert.deepEqual(await verifyChain(pool), { ok: true, events: (await pool.query('SELECT count(*)::int AS n FROM events')).rows[0].n });
  });

  test('a spec that writes code, or whose plan leaves a task out, is retried with the findings', async () => {
    await submit(pool, specEnvelope('WI-S'), new Date());
    const coding = agent((request) => {
      writeSpec(request.cwd, { items: [PLAN.items[0]] });
      fs.writeFileSync(path.join(request.cwd, 'src', 'slugify.js'), FIXED_SLUGIFY);
    });
    const done = await claimAndRun(['spec'], coding);
    assert.equal(done.verdict, 'FAILED');
    const [retry] = await childOf('WI-S');
    assert.equal(retry?.type, 'spec');
    assert.deepEqual(retry?.envelope.prior_findings, [
      'files written outside the change and the plan: src/slugify.js',
      'plan: task 1.2 of tasks.md is in no item',
      'plan: the scenario "Repeated spaces" is in no item',
    ]);
    assert.equal(retry?.envelope.change, CHANGE);
  });

  test('what OpenSpec rejects fails with its issues; the third failed attempt goes to a person', async () => {
    // Two failed attempts already, as two earlier runs would have left them.
    await submit(pool, specEnvelope('WI-1'), new Date());
    const second = specRetryItem((await getWorkItem(pool, 'WI-1'))!, ['first findings'], new Date());
    await submit(pool, second, new Date());
    const third = specRetryItem((await getWorkItem(pool, second.id))!, ['second findings'], new Date());
    await submit(pool, third, new Date());
    await pool.query("UPDATE work_items SET status = 'completed', verdict = 'FAILED' WHERE id = ANY($1)", [['WI-1', second.id]]);

    const noScenario = agent((request) => writeSpec(request.cwd, PLAN, '## ADDED Requirements\n\n### Requirement: Accents removed\n\nslugify SHALL drop accents.\n'));
    const done = await claimAndRun(['spec'], noScenario);
    assert.equal(done.id, third.id);
    assert.equal(done.verdict, 'FAILED');
    const reasons = await reasonsOf(done.id);
    assert.ok(reasons.some((r) => r.startsWith('openspec validate --strict failed: ')), reasons.join('\n'));
    assert.ok(reasons.includes('plan: the specification has no "#### Scenario:"'));
    const [tieBreak] = await childOf(done.id);
    assert.equal(tieBreak?.type, 'approval');
    assert.equal(tieBreak?.envelope.subject, null);
    assert.match(String(tieBreak?.envelope.note), /^Tie-break: the specification failed 3 times/);
  });

  test('a blocked spec asks a person; revising it tries again from the base branch', async () => {
    await submit(pool, specEnvelope('WI-S'), new Date());
    const blocked = agent(() => undefined, { ...VALID_ENVELOPE, status: 'blocked', limits: ['Should "ß" become "ss" or "s"?'] });
    await claimAndRun(['spec'], blocked);
    const [approval] = await childOf('WI-S');
    assert.equal(approval?.envelope.subject, null);
    assert.match(String(approval?.envelope.note), /blocked: the agent declared itself blocked \| Should "ß" become "ss" or "s"\?/);

    const approved = await decideApproval(pool, approval!.id, 'approved', owner, undefined, new Date());
    assert.deepEqual(approved.queued, [], 'nothing to build on');
    assert.match(approved.notices[0]!, /no specification to build on/);
  });

  test('a revision that changes only the plan keeps the approved files', async () => {
    const approval = await specApproval();
    const specCommit = (approval.envelope.subject as Subject).commit;
    const revised = await decideApproval(pool, approval.id, 'rejected', owner, 'One item is enough', new Date(), { revise: true });
    const revision = (await getWorkItem(pool, revised.queued[0]!.id))!;
    assert.equal(revision.envelope.base_ref, specCommit);

    const onePlan: SpecPlan = { items: [{ tasks: ['1.1', '1.2'], goal: 'Fix slugify', allow: ['src/slugify.js'], risk: 'R1', scenarios: ['Accented title', 'Repeated spaces'] }] };
    const reviser = agent((request) => {
      assert.ok(request.prompt.includes('- One item is enough'));
      // jsonb keeps its own key order, so the plan is looked for by content, not by its exact text.
      assert.ok(request.prompt.includes('"goal":"Collapse separators in slugify"'), 'the previous plan is shown');
      fs.writeFileSync(path.join(request.cwd, PLAN_FILE), JSON.stringify(onePlan));
    });
    const done = await claimAndRun(['spec'], reviser);
    assert.equal(done.verdict, 'PASSED', (await reasonsOf(done.id)).join('\n'));
    const [second] = await childOf(done.id);
    const subject = second!.envelope.subject as Subject;
    assert.equal(subject.commit, specCommit, 'nothing to commit: the approved files are the same');
    assert.equal(subject.base, git(project.repo, 'rev-parse', 'main'));
    assert.deepEqual(second!.envelope.plan, onePlan);
  });
});

describe('decisions on a specification', () => {
  setUpFlows();

  test('approving the spec starts item 1 from the spec commit; approving item 1 starts item 2 from its commit', async () => {
    const approval = await specApproval();
    const specCommit = (approval.envelope.subject as Subject).commit;

    const decided = await decideApproval(pool, approval.id, 'approved', owner, undefined, new Date());
    assert.equal(decided.mergeCommand, null, 'a spec reaches the default branch with the items built on it');
    assert.deepEqual(decided.queued.map((q) => q.description), ['item 1 of 2: Remove accents in slugify']);
    const first = (await getWorkItem(pool, decided.queued[0]!.id))!;
    assert.equal(first.type, 'dev');
    assert.equal(first.parentId, approval.id);
    assert.equal(first.risk, 'R1');
    assert.equal(first.envelope.base_ref, specCommit);
    assert.deepEqual(first.envelope.scope, { allow: ['src/slugify.js'], deny: ['test/**', 'openspec/**'] });
    assert.deepEqual(first.envelope.checks, project.profile.dev.checks);
    assert.deepEqual(first.envelope.inputs, [{ kind: 'spec', ref: CHANGE, commit: specCommit, sha256: (approval.envelope.subject as Subject).diff_sha256 }]);
    const task = first.envelope.spec_task as SpecTask;
    assert.deepEqual([task.index, task.total, task.tasks, task.scenarios.map((s) => s.name)], [0, 2, ['1.1'], ['Accented title']]);

    // Item 1 runs from the spec commit: the specification is there to read, and closed to writing.
    const developer = agent((request) => {
      assert.ok(fs.existsSync(path.join(request.cwd, 'openspec', 'changes', CHANGE, 'proposal.md')), 'the developer can read the specification');
      fs.writeFileSync(path.join(request.cwd, 'src', 'slugify.js'), FIXED_SLUGIFY);
    });
    const built = await claimAndRun(['dev'], developer);
    assert.equal(built.verdict, 'PASSED', (await reasonsOf(built.id)).join('\n'));
    assert.ok(developer.requests[0]!.prompt.includes('- **WHEN** slugify("Árbol") is called'));
    assert.ok(developer.requests[0]!.guard!.writeDeny.includes('openspec/**'));
    const [review] = await childOf(built.id);
    assert.deepEqual((review!.envelope.spec_task as SpecTask).tasks, ['1.1'], 'the scenarios travel with the change to its review');
    const subject = review!.envelope.subject as Subject;
    assert.equal(subject.base, specCommit, 'the diff of item 1 is its own change, not the specification');

    // The person approves item 1 (review and QA have their own tests): item 2 starts from its commit.
    const changeApproval = approvalItem(review!, subject, 'Review and QA passed.', new Date());
    await submit(pool, changeApproval, new Date());
    const second = await decideApproval(pool, changeApproval.id, 'approved', owner, undefined, new Date());
    assert.match(second.mergeCommand ?? '', /merge --no-ff wp\/WI-/);
    assert.deepEqual(second.queued.map((q) => q.description), ['item 2 of 2: Collapse separators in slugify']);
    const next = (await getWorkItem(pool, second.queued[0]!.id))!;
    assert.equal(next.parentId, approval.id, 'every item hangs from the approval of the specification');
    assert.equal(next.envelope.base_ref, subject.commit);
    assert.equal(next.envelope.idempotency_key, `${approval.id}:item:2`);

    // The last item queues nothing more.
    const lastApproval = approvalItem(next, null, 'The agent is blocked.', new Date());
    await submit(pool, lastApproval, new Date());
    const last = await decideApproval(pool, lastApproval.id, 'approved', owner, undefined, new Date());
    assert.deepEqual([last.queued, last.notices], [[], [`That was the last item of the spec "${CHANGE}".`]]);
    assert.deepEqual(await verifyChain(pool), { ok: true, events: (await pool.query('SELECT count(*)::int AS n FROM events')).rows[0].n });
  });

  test('an item that ends with nothing to build on, or is rejected, stops the ones after it', async () => {
    const approval = await specApproval();
    const { queued } = await decideApproval(pool, approval.id, 'approved', owner, undefined, new Date());
    const first = (await getWorkItem(pool, queued[0]!.id))!;

    const blocked = approvalItem(first, null, 'The agent is blocked.', new Date());
    await submit(pool, blocked, new Date());
    const acknowledged = await decideApproval(pool, blocked.id, 'approved', owner, undefined, new Date());
    assert.deepEqual([acknowledged.queued, acknowledged.notices], [[], [`Item 1 of the spec "${CHANGE}" produced no change to build on: items 2 to 2 were not queued.`]]);

    const again = approvalItem({ ...first, id: 'WI-OTHER' }, null, 'Tie-break.', new Date());
    await submit(pool, { ...again, idempotency_key: 'other', parent_id: first.id }, new Date());
    const rejected = await decideApproval(pool, again.id, 'rejected', owner, 'not like this', new Date());
    assert.deepEqual([rejected.queued, rejected.notices], [[], [`Items 2 to 2 of the spec "${CHANGE}" were not queued.`]]);
  });

  test('rejecting a spec with --revise asks for a new version from where it was', async () => {
    const approval = await specApproval();
    const revised = await decideApproval(pool, approval.id, 'rejected', owner, 'One item is enough', new Date(), { revise: true });
    assert.equal(revised.mergeCommand, null);
    const revision = (await getWorkItem(pool, revised.queued[0]!.id))!;
    assert.equal(revision.type, 'spec');
    assert.equal(revision.parentId, approval.id);
    assert.equal(revision.envelope.change, CHANGE);
    assert.equal(revision.envelope.base_ref, (approval.envelope.subject as Subject).commit);
    assert.equal(revision.envelope.base_sha, git(project.repo, 'rev-parse', 'main'));
    assert.deepEqual(revision.envelope.previous_plan, PLAN);
    assert.deepEqual(revision.envelope.revision_notes, ['One item is enough']);
  });

  test('--revise is only for rejecting a spec, and needs a note', async () => {
    const approval = await specApproval();
    await assert.rejects(decideApproval(pool, approval.id, 'approved', owner, 'x', new Date(), { revise: true }), /--revise applies only when rejecting the approval of a spec/);
    await assert.rejects(decideApproval(pool, approval.id, 'rejected', owner, undefined, new Date(), { revise: true }), /--revise needs --note/);
    const other = approvalItem(approval, null, 'not a spec', new Date());
    await submit(pool, other, new Date());
    await assert.rejects(decideApproval(pool, other.id, 'rejected', owner, 'x', new Date(), { revise: true }), /--revise applies only/);
  });
});

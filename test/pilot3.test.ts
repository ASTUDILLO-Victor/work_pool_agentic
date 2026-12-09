// Pieces added for pilot 3 (a change to production code of Murano V3 inventario): reopening a baseline
// test file for one item, the assertion floor on existing test files and checks run on some paths.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, test } from 'node:test';
import { decider } from '../src/approvals.ts';
import { git } from '../src/git.ts';
import { decide, type GuardPolicy } from '../src/guard/policy.ts';
import { checkPermissions } from '../src/handlers/context.ts';
import { reviewItem } from '../src/handlers/followups.ts';
import { devPrompt, reviewPrompt } from '../src/handlers/prompts.ts';
import { assertionWeakening, weakenedTestFiles } from '../src/handlers/test-integrity.ts';
import { deriveDevVerdict } from '../src/handlers/verdicts.ts';
import type { ProjectProfile } from '../src/projects.ts';
import { VALID_ENVELOPE } from '../src/provider/fake.ts';
import type { Check, WorkItem } from '../src/queue.ts';
import { ReopenError, reopenFiles } from '../src/scope.ts';

let dir: string;
before(() => {
  dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'harness-pilot3-')));
});
after(() => fs.rmSync(dir, { recursive: true, force: true }));

const VEHICULOS = 'src/modules/inventario/vehiculos/component.spec.ts';
const PRODUCTO = 'src/modules/inventario/producto/controller.spec.ts';
const TSC: Check = { command: 'node', args: ['node_modules/typescript/bin/tsc', '--noEmit'] };
const JEST: Check = {
  command: 'node',
  args: ['node_modules/jest/bin/jest.js', '--no-coverage'],
  kind: 'jest-baseline',
  acceptsPaths: true,
  baseline: [`${PRODUCTO} > destacado`, `${VEHICULOS} > insert`, `${VEHICULOS} > update`],
};
const DEV = {
  checks: [TSC, JEST],
  scopeAllow: ['src/**'],
  scopeDeny: ['src/middlewares/**', 'src/globals/**', 'src/connections/**', PRODUCTO, VEHICULOS],
  risk: 'R1',
  effort: 'low',
  budgetUsd: 3,
  timeoutMinutes: 30,
} as ProjectProfile['dev'];

describe('reopening a baseline test file (WP-ADR-022)', () => {
  test('lifts its deny entry, keeps it in scope and makes its tests count again', () => {
    const opened = reopenFiles(DEV, ['src/modules/inventario/vehiculos/**'], [`./${VEHICULOS}`]);
    assert.deepEqual(opened.reopened, [VEHICULOS]);
    assert.ok(!opened.scope.deny.includes(VEHICULOS));
    assert.ok(opened.scope.deny.includes(PRODUCTO), 'the other baseline file stays closed');
    assert.ok(opened.scope.deny.includes('src/middlewares/**'));
    assert.deepEqual(opened.scope.allow, ['src/modules/inventario/vehiculos/**'], 'already covered by --allow');
    assert.deepEqual(opened.checks[1]!.baseline, [`${PRODUCTO} > destacado`]);
    assert.equal(opened.checks[0], TSC, 'other checks are untouched');
    assert.equal(DEV.checks[1]!.baseline!.length, 3, 'the profile is not modified');
  });

  test('adds the file to a narrower allow list', () => {
    const opened = reopenFiles(DEV, ['src/modules/inventario/vehiculos/component.ts'], [VEHICULOS]);
    assert.deepEqual(opened.scope.allow, ['src/modules/inventario/vehiculos/component.ts', VEHICULOS]);
  });

  test('refuses files with no baseline failure, and forbidden zones', () => {
    assert.throws(() => reopenFiles(DEV, ['src/**'], ['src/modules/inventario/caja/component.spec.ts']), ReopenError);
    const zoned = { ...DEV, checks: [{ ...JEST, baseline: ['src/middlewares/token.spec.ts > x'] }], scopeDeny: [...DEV.scopeDeny, 'src/middlewares/token.spec.ts'] };
    assert.throws(() => reopenFiles(zoned, ['src/**'], ['src/middlewares/token.spec.ts']), /forbidden zone/);
  });
});

describe('assertion floor on existing test files', () => {
  const base = "it('a', () => { expect(1).toBe(1); expect(2).toBe(2); });\nit('b', () => { expect(3).toBe(3); });\n";

  test('more assertions or fixed setup pass; fewer, skipped or focused fail', () => {
    assert.equal(assertionWeakening('a.spec.ts', base, `${base}it('c', () => { expect(4).toBe(4); });\n`), null);
    assert.equal(assertionWeakening('a.spec.ts', base, base.replace("it('b'", "it('b2'")), null);
    assert.match(assertionWeakening('a.spec.ts', base, base.replace(' expect(2).toBe(2);', '')) ?? '', /assertions went from 3 to 2/);
    assert.match(assertionWeakening('a.spec.ts', base, base.replace("it('b'", "it.skip('b'")) ?? '', /skipped or focused tests went from 0 to 1/);
    assert.match(assertionWeakening('a.spec.ts', base, base.replace("it('a'", "xit('a'")) ?? '', /skipped or focused/);
    assert.match(assertionWeakening('a.spec.ts', base, base.replace("it('a'", "it.only('a'")) ?? '', /skipped or focused/);
    assert.match(assertionWeakening('a.spec.ts', base, null) ?? '', /deleted/);
  });

  test('compares changed test files with the base commit; new files are not compared', () => {
    const repo = path.join(dir, 'repo');
    fs.mkdirSync(path.join(repo, 'src'), { recursive: true });
    fs.writeFileSync(path.join(repo, 'src', 'old.spec.ts'), base);
    fs.writeFileSync(path.join(repo, 'src', 'code.ts'), 'export const x = 1;\n');
    git(repo, 'init', '-q', '-b', 'main');
    git(repo, 'add', '-A');
    git(repo, 'commit', '-q', '-m', 'base');
    const baseSha = git(repo, 'rev-parse', 'HEAD');
    fs.writeFileSync(path.join(repo, 'src', 'old.spec.ts'), base.replace(' expect(3).toBe(3);', ''));
    fs.writeFileSync(path.join(repo, 'src', 'new.spec.ts'), "it('n', () => {});\n");
    const changed = ['src/code.ts', 'src/new.spec.ts', 'src/old.spec.ts'];
    assert.deepEqual(weakenedTestFiles(repo, baseSha, changed, ['**/*.spec.ts']), ['src/old.spec.ts: assertions went from 3 to 2']);
    assert.deepEqual(weakenedTestFiles(repo, baseSha, changed, []), [], 'no test globs, no comparison');
  });

  test('a weakened test fails the dev verdict', () => {
    const passing = { command: 'c', exitCode: 0, passed: true, timedOut: false, outputTail: '' };
    const judgement = deriveDevVerdict({
      runStatus: 'ok',
      envelope: { ...VALID_ENVELOPE, validation: 'pass' },
      checks: [passing],
      changed: ['src/old.spec.ts'],
      outOfScope: [],
      weakenedTests: ['src/old.spec.ts: assertions went from 3 to 2'],
    });
    assert.equal(judgement.verdict, 'FAILED');
    assert.match(judgement.reasons.join('\n'), /a test was weakened: src\/old\.spec\.ts/);
  });
});

describe('checks run on some paths (WP-ADR-023)', () => {
  const jest = 'node node_modules/jest/bin/jest.js --no-coverage';
  const tsc = 'node node_modules/typescript/bin/tsc --noEmit';
  const policy = (): GuardPolicy => {
    fs.mkdirSync(path.join(dir, 'wt', 'src', 'mod'), { recursive: true });
    return { version: 1, root: path.join(dir, 'wt'), writeAllow: [], writeDeny: [], commands: [tsc, jest], pathCommands: [jest], extraTools: [], logPath: '' };
  };
  const run = (command: string) => decide(policy(), { tool_name: 'PowerShell', tool_input: { command } });

  test('the check followed by files or folders inside the worktree is allowed', () => {
    assert.equal(run(jest).decision, 'allow');
    assert.equal(run(`${jest} src/mod/a.spec.ts`).decision, 'allow');
    assert.equal(run(`${jest}  src/mod src\\mod\\b.spec.ts`).decision, 'allow');
  });

  test('options, outside paths, secrets, compounds and other commands are denied', () => {
    assert.equal(run(`${jest} --config evil.js`).rule, 'path-argument');
    assert.equal(run(`${jest} src/mod --watch`).rule, 'path-argument');
    assert.equal(run(`${jest} ../other`).rule, 'outside-root');
    assert.equal(run(`${jest} C:/Windows`).rule, 'path-argument');
    assert.equal(run(`${jest} .env`).rule, 'secret-file');
    assert.equal(run(`${jest} src/mod; whoami`).rule, 'compound-command');
    assert.equal(run(`${jest} "src/mod"`).rule, 'path-argument');
    assert.equal(run(`${tsc} src/mod/a.ts`).rule, 'command-not-listed', 'tsc does not accept paths');
  });

  test('Claude Code rules match: exact commands, plus a prefix rule only for checks that accept paths', () => {
    const { commands, pathCommands, allowedTools } = checkPermissions([{ command: 'node', args: ['node_modules/typescript/bin/tsc', '--noEmit'] }, { command: 'node', args: ['node_modules/jest/bin/jest.js', '--no-coverage'], acceptsPaths: true }]);
    assert.deepEqual(commands, [tsc, jest]);
    assert.deepEqual(pathCommands, [jest]);
    assert.ok(allowedTools.includes(`PowerShell(${jest} *)`) && allowedTools.includes(`Bash(${jest} *)`));
    assert.ok(!allowedTools.some((rule) => rule.startsWith(`PowerShell(${tsc} `) || rule.startsWith(`Bash(${tsc} `)));
  });
});

test('a delegated decision names the agent and the person who delegated (WP-ADR-024)', () => {
  assert.deepEqual(decider(undefined, undefined, 'ana'), { kind: 'human', id: 'ana' });
  assert.deepEqual(decider('claude-code', 'QA passed', 'ana'), { kind: 'agent', id: 'claude-code (delegated by ana)' });
  assert.throws(() => decider('claude-code', undefined, 'ana'), /needs --note/);
  assert.throws(() => decider(' ', 'x', 'ana'), /name of the agent/);
});

test('reopened files reach the prompts and the follow-ups', () => {
  const item = {
    id: 'WI-1',
    projectId: 'p',
    risk: 'R1',
    envelope: { id: 'WI-1', type: 'dev', pool: 'dev', project_id: 'p', risk: 'R1', idempotency_key: 'k', goal: 'fix it', inputs: [], scope: { allow: ['src/**'] }, deliverable: { kind: 'patch' }, budget: { minutes_max: 1, on_exceed: 'abort' }, checks: [JEST], reopened: [VEHICULOS] },
  } as unknown as WorkItem;
  const dev = devPrompt(item);
  assert.match(dev, /reopened for this task by a person/);
  assert.match(dev, new RegExp(`- ${VEHICULOS.replace(/\./g, '\\.')}`));
  assert.match(dev, /may also be followed by relative paths/);
  assert.match(reviewPrompt(item, 'diff', ['c'], ['c']), /line by line against the base/);
  const subject = { repo: 'r', branch: 'b', base: 'x', commit: 'y', diff_sha256: 'z' };
  assert.deepEqual(reviewItem(item, subject, new Date()).reopened, [VEHICULOS]);
});

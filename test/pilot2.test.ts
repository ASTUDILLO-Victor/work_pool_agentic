// Pieces added for pilot 2 (Murano V3 inventario): baseline-aware Jest check, npm without a shell,
// setup with secrets, diff size limit, minimum verification level and repository context.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, test } from 'node:test';
import { diffLineCount, git } from '../src/git.ts';
import { checkEnvironment, jestFailures, projectContext, resolveCommand, runChecks, runSetup } from '../src/handlers/context.ts';
import { deriveDevVerdict, deriveQaVerdict } from '../src/handlers/verdicts.ts';
import type { ProjectProfile } from '../src/projects.ts';
import { VALID_ENVELOPE } from '../src/provider/fake.ts';
import { levelAtLeast } from '../src/qa/adapters.ts';
import { runProcess } from '../src/process.ts';

let dir: string;

before(() => {
  dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'harness-pilot2-')));
});
after(() => fs.rmSync(dir, { recursive: true, force: true }));

// Stands in for Jest: writes a JSON report with the given failures to --outputFile and exits 1 if any.
const FAKE_JEST = `
const out = process.argv.find((a) => a.startsWith('--outputFile='))?.slice(13);
const failing = JSON.parse(process.env.FAKE_FAILING ?? '[]');
const path = require('node:path');
const results = failing.map(([file, name]) => ({ name: path.join(process.cwd(), file), status: 'failed', assertionResults: [{ status: 'failed', fullName: name }] }));
results.push({ name: path.join(process.cwd(), 'src/ok.spec.ts'), status: 'passed', assertionResults: [{ status: 'passed', fullName: 'ok' }] });
if (out) require('node:fs').writeFileSync(out, JSON.stringify({ numTotalTests: failing.length + 1, testResults: results }));
process.exit(failing.length ? 1 : 0);
`;

describe('baseline-aware Jest check', () => {
  test('failure ids are relative to the worktree and stable', () => {
    const report = {
      testResults: [
        { name: path.join(dir, 'src', 'a.spec.ts'), status: 'failed', assertionResults: [{ status: 'failed', fullName: 'A › does x' }, { status: 'passed', fullName: 'A › does y' }] },
        { name: path.join(dir, 'src', 'b.spec.ts'), status: 'failed', assertionResults: [] },
      ],
    };
    assert.deepEqual(jestFailures(report, dir), ['src/a.spec.ts > A › does x', 'src/b.spec.ts > (the suite failed to run)']);
  });

  test('passes with only the known failures and fails on a new one', async () => {
    const script = path.join(dir, 'fake-jest.cjs');
    fs.writeFileSync(script, FAKE_JEST);
    const check = { command: 'node', args: [script], kind: 'jest-baseline' as const, baseline: ['src/old.spec.ts > Old › broken'] };
    const run = async (failing: string[][]) => {
      process.env.FAKE_FAILING = JSON.stringify(failing);
      try {
        return (await runChecks(dir, [check], 60_000, dir))[0]!;
      } finally {
        delete process.env.FAKE_FAILING;
      }
    };
    const known = await run([['src/old.spec.ts', 'Old › broken']]);
    assert.equal(known.passed, true, 'exit code 1, but only the baseline failure');
    assert.match(known.outputTail, /1 of them already failing/);

    const fresh = await run([['src/old.spec.ts', 'Old › broken'], ['src/new.spec.ts', 'New › regressed']]);
    assert.equal(fresh.passed, false);
    assert.match(fresh.outputTail, /New failures:\nsrc\/new\.spec\.ts > New › regressed/);
    assert.equal(fs.readdirSync(dir).filter((f) => f.startsWith('check-')).length, 0, 'the report file is removed');
  });

  test('a suite that produced no report does not pass', async () => {
    const result = (await runChecks(dir, [{ command: 'node', args: ['-e', 'process.exit(1)'], kind: 'jest-baseline', baseline: [] }], 60_000, dir))[0]!;
    assert.equal(result.passed, false);
    assert.match(result.outputTail, /did not produce a report/);
  });
});

test('checks and setup do not inherit the settings of an outer npm run', () => {
  const env = checkEnvironment({ PATH: 'p', npm_config_loglevel: 'silent', npm_lifecycle_event: 'harness', NPM_CONFIG_USERCONFIG: 'x', INIT_CWD: 'c', NODE_TEST_CONTEXT: 'child' });
  assert.deepEqual(Object.keys(env), ['PATH']);
});

test('npm runs without a shell through npm-cli.js', async () => {
  const { file, args } = resolveCommand('npm', ['--version']);
  assert.equal(file, process.execPath);
  assert.match(args[0] ?? '', /npm-cli\.js$/);
  const result = await runProcess(file, args, { cwd: dir, timeoutMs: 60_000 });
  assert.equal(result.exitCode, 0);
  assert.match(result.stdout.trim(), /^\d+\.\d+\.\d+$/);
});

test('setup gets its secret, and a failure never shows it', async () => {
  const tokenFile = path.join(dir, 'token.txt');
  fs.writeFileSync(tokenFile, 'npm_secretValueThatMustNotLeak42');
  process.env.HARNESS_NPM_TOKEN_FILE = tokenFile;
  try {
    await runSetup([{ command: 'node', args: ['-e', "if (process.env.NPM_TOKEN !== 'npm_secretValueThatMustNotLeak42') process.exit(2)"], secrets: ['NPM_TOKEN'] }], dir, dir);
    await assert.rejects(
      runSetup([{ command: 'node', args: ['-e', 'console.error("token is " + process.env.NPM_TOKEN); process.exit(1)'], secrets: ['NPM_TOKEN'] }], dir, dir),
      (error: Error) => {
        assert.ok(!error.message.includes('npm_secretValueThatMustNotLeak42'));
        assert.match(error.message, /token is <NPM_TOKEN>/);
        return true;
      },
    );
  } finally {
    delete process.env.HARNESS_NPM_TOKEN_FILE;
  }
});

test('diff size counts modified and new lines', () => {
  const repo = path.join(dir, 'repo');
  fs.mkdirSync(repo);
  fs.writeFileSync(path.join(repo, 'a.txt'), 'one\ntwo\nthree\n');
  git(repo, 'init', '-q', '-b', 'main');
  git(repo, 'add', '-A');
  git(repo, 'commit', '-q', '-m', 'init');
  fs.writeFileSync(path.join(repo, 'a.txt'), 'one\nTWO\nthree\nfour\n');
  fs.writeFileSync(path.join(repo, 'b.txt'), 'x\ny\nz\n');
  assert.equal(diffLineCount(repo), 3 + 3, 'a.txt: +2 -1; b.txt: +3');
});

describe('verdict rules for pilot 2', () => {
  const passing = { command: 'c', exitCode: 0, passed: true, timedOut: false, outputTail: '' };
  test('a change over the line limit fails', () => {
    const base = { runStatus: 'ok' as const, envelope: { ...VALID_ENVELOPE, validation: 'pass' as const }, checks: [passing], changed: ['src/a.ts'], outOfScope: [] };
    assert.equal(deriveDevVerdict({ ...base, diffLines: 400, maxDiffLines: 400 }).verdict, 'PASSED');
    const over = deriveDevVerdict({ ...base, diffLines: 401, maxDiffLines: 400 });
    assert.equal(over.verdict, 'FAILED');
    assert.match(over.reasons[0] ?? '', /401 lines .* limit of 400/);
  });

  test('the minimum verification level decides whether QA can judge', () => {
    const suite = { exitCode: 0, total: 3, failed: 0, failures: [] };
    const artifact = { deployOk: true, ready: true, level: 'ARTIFACT_VERIFIED' as const, suite, healthyAfter: true };
    assert.equal(deriveQaVerdict(artifact).verdict, 'BLOCKED', 'default minimum is MACHINE_VERIFIED');
    assert.equal(deriveQaVerdict({ ...artifact, minimumLevel: 'ARTIFACT_VERIFIED' }).verdict, 'PASSED');
    assert.equal(levelAtLeast('MACHINE_VERIFIED', 'ARTIFACT_VERIFIED'), true);
    assert.equal(levelAtLeast('OPERATOR_ATTESTED', 'ARTIFACT_VERIFIED'), false);
  });
});

test('the project context includes the repository files the profile lists', () => {
  const root = path.join(dir, 'ctx');
  fs.mkdirSync(root);
  fs.writeFileSync(path.join(root, 'CLAUDE.md'), '# Rules\nFilter every query by codEmpresa.');
  const profile = { context: 'Murano V3 inventario.', contextFiles: ['CLAUDE.md', 'MISSING.md'] } as ProjectProfile;
  const context = projectContext(profile, root);
  assert.match(context, /^Murano V3 inventario\./);
  assert.match(context, /## CLAUDE\.md \(from the repository\)\n# Rules\nFilter every query by codEmpresa\./);
  assert.doesNotMatch(context, /MISSING/);
});

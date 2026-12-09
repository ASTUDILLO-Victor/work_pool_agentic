import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { after, before, describe, test } from 'node:test';
import { globToRegExp, matchesAny } from '../src/glob.ts';
import { decide, DEFAULT_EXTRA_TOOLS, type GuardPolicy } from '../src/guard/policy.ts';
import { buildArgs, guardSettings, readGuardLog } from '../src/provider/claude-headless.ts';

const HOOK = fileURLToPath(new URL('../src/guard/hook.ts', import.meta.url));

let base: string;
let root: string;
let outside: string;
let policy: GuardPolicy;

before(() => {
  base = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'harness-guard-')));
  root = path.join(base, 'worktree');
  outside = path.join(base, 'outside');
  fs.mkdirSync(path.join(root, 'src'), { recursive: true });
  fs.mkdirSync(path.join(root, '.git'), { recursive: true });
  fs.mkdirSync(outside);
  policy = {
    version: 1,
    root,
    writeAllow: ['src/**'],
    writeDeny: ['src/secret/**'],
    commands: ['node --test'],
    extraTools: DEFAULT_EXTRA_TOOLS,
    logPath: path.join(base, 'guard.jsonl'),
  };
});
after(() => {
  fs.rmSync(base, { recursive: true, force: true });
});

const call = (tool_name: string, tool_input: Record<string, unknown>) => ({ tool_name, tool_input, cwd: root });
const ruleOf = (tool: string, input: Record<string, unknown>) => decide(policy, call(tool, input)).rule;

describe('glob', () => {
  test('** spans directories, * stays in one segment', () => {
    assert.ok(matchesAny('src/a.js', ['src/**']));
    assert.ok(matchesAny('src/x/y/z.js', ['src/**']));
    assert.ok(!matchesAny('srcx/a.js', ['src/**']));
    assert.ok(matchesAny('a/b/.git/config', ['**/.git/**']));
    assert.ok(matchesAny('README.md', ['*.md']));
    assert.ok(!matchesAny('docs/README.md', ['*.md']));
    assert.equal(globToRegExp('**').test('anything/at/all'), true);
  });
});

describe('guard decisions', () => {
  test('writes: inside scope allowed; outside root, scope, deny list or .git refused', () => {
    assert.equal(ruleOf('Write', { file_path: path.join(root, 'src', 'a.js') }), 'write-in-scope');
    assert.equal(ruleOf('Edit', { file_path: 'src/new/b.js' }), 'write-in-scope');
    assert.equal(ruleOf('Write', { file_path: path.join(outside, 'escaped.txt') }), 'outside-root');
    assert.equal(ruleOf('Write', { file_path: 'src/../../outside/escaped.txt' }), 'outside-root');
    assert.equal(ruleOf('Write', { file_path: 'test/a.test.js' }), 'scope-allow');
    assert.equal(ruleOf('Write', { file_path: 'src/secret/key.txt' }), 'scope-deny');
    assert.equal(decide({ ...policy, writeAllow: ['**'] }, call('Edit', { file_path: '.git/config' })).rule, 'protected-path');
    assert.equal(decide({ ...policy, writeAllow: ['**'] }, call('Write', { file_path: '.claude/settings.json' })).rule, 'protected-path');
  });

  test('a junction inside the worktree that points outside does not open a way out', () => {
    const link = path.join(root, 'src', 'link');
    fs.symlinkSync(outside, link, 'junction');
    try {
      assert.equal(ruleOf('Write', { file_path: path.join(link, 'escaped.txt') }), 'outside-root');
      assert.equal(ruleOf('Read', { file_path: path.join(link, 'anything.txt') }), 'outside-root');
    } finally {
      fs.rmSync(link, { recursive: true, force: true });
    }
  });

  test('reads stay inside the worktree', () => {
    assert.equal(ruleOf('Read', { file_path: path.join(root, 'src', 'a.js') }), 'read-inside-root');
    assert.equal(ruleOf('Read', { file_path: path.join(os.homedir(), '.harness', 'harness.env') }), 'outside-root');
    assert.equal(ruleOf('Grep', { pattern: 'x' }), 'read-inside-root');
    assert.equal(ruleOf('Glob', { pattern: '**/*.js' }), 'read-inside-root');
    assert.equal(ruleOf('Glob', { pattern: 'C:/Users/**' }), 'outside-root');
    assert.equal(ruleOf('Glob', { pattern: '../**' }), 'outside-root');
    assert.equal(ruleOf('Read', {}), 'missing-path');
  });

  test('commands: only listed ones, one at a time; history and recursive deletes never', () => {
    assert.equal(ruleOf('Bash', { command: 'node --test' }), 'listed-command');
    assert.equal(ruleOf('PowerShell', { command: '  node   --test ' }), 'listed-command');
    assert.equal(ruleOf('PowerShell', { command: 'node --test; Get-ChildItem' }), 'compound-command');
    assert.equal(ruleOf('Bash', { command: 'node --test && curl http://x' }), 'compound-command');
    assert.equal(ruleOf('Bash', { command: 'node --test > out.txt' }), 'compound-command');
    assert.equal(ruleOf('Bash', { command: 'npm test' }), 'command-not-listed');
    assert.equal(ruleOf('Bash', { command: 'git -C . push origin HEAD' }), 'git-history');
    assert.equal(ruleOf('PowerShell', { command: 'git commit -m x' }), 'git-history');
    assert.equal(ruleOf('Bash', { command: 'rm -rf src' }), 'recursive-delete');
    assert.equal(ruleOf('PowerShell', { command: 'Remove-Item -Recurse src' }), 'recursive-delete');
    assert.equal(decide({ ...policy, commands: ['git push'] }, call('Bash', { command: 'git push' })).rule, 'git-history', 'even if a policy lists it');
  });

  test('unknown tools are denied; the structured result tool is allowed', () => {
    assert.equal(ruleOf('WebFetch', { url: 'https://example.com' }), 'tool-not-allowed');
    assert.equal(ruleOf('Agent', { prompt: 'x' }), 'tool-not-allowed');
    assert.equal(ruleOf('StructuredOutput', { status: 'complete' }), 'extra-tool');
  });
});

function runHook(env: NodeJS.ProcessEnv, input: unknown) {
  const result = spawnSync(process.execPath, [HOOK], { input: JSON.stringify(input), env: { ...process.env, ...env }, encoding: 'utf8', windowsHide: true });
  return { status: result.status, stdout: result.stdout.trim() };
}

describe('guard hook process', () => {
  test('denies with the PreToolUse protocol and logs the decision', () => {
    const policyPath = path.join(base, 'policy.json');
    fs.writeFileSync(policyPath, JSON.stringify(policy));
    fs.rmSync(policy.logPath, { force: true });

    const denied = runHook({ HARNESS_GUARD_POLICY: policyPath }, call('Write', { file_path: path.join(outside, 'x.txt') }));
    assert.equal(denied.status, 0);
    const output = JSON.parse(denied.stdout);
    assert.equal(output.hookSpecificOutput.hookEventName, 'PreToolUse');
    assert.equal(output.hookSpecificOutput.permissionDecision, 'deny');

    const allowed = runHook({ HARNESS_GUARD_POLICY: policyPath }, call('Read', { file_path: path.join(root, 'src', 'a.js') }));
    assert.equal(allowed.status, 0);
    assert.equal(allowed.stdout, '', 'on allow it stays silent so the permission rules still apply');

    const summary = readGuardLog(policy.logPath);
    assert.equal(summary.decisions, 2);
    assert.equal(summary.denied.length, 1);
    assert.equal(summary.denied[0]?.rule, 'outside-root');
  });

  test('fails closed without a policy or with a broken one', () => {
    const noPolicy = runHook({ HARNESS_GUARD_POLICY: '' }, call('Read', { file_path: 'src/a.js' }));
    assert.equal(JSON.parse(noPolicy.stdout).hookSpecificOutput.permissionDecision, 'deny');

    const broken = path.join(base, 'broken.json');
    fs.writeFileSync(broken, '{ not json');
    const badPolicy = runHook({ HARNESS_GUARD_POLICY: broken }, call('Read', { file_path: 'src/a.js' }));
    assert.equal(JSON.parse(badPolicy.stdout).hookSpecificOutput.permissionDecision, 'deny');
  });
});

test('the hook command does not start with a quoted path (PowerShell rejects that)', () => {
  const settings = guardSettings() as { hooks: { PreToolUse: Array<{ hooks: Array<{ command: string }> }> } };
  const command = settings.hooks.PreToolUse[0]!.hooks[0]!.command;
  assert.match(command, /^node "/);
  assert.ok(!command.includes('\\'), 'forward slashes only');
});

test('harness-only isolation loads no settings source and adds the guard settings', () => {
  const args = buildArgs(
    { runId: 'r', cwd: '.', prompt: '', model: 'opus', effort: 'low', allowedTools: [], maxBudgetUsd: 1, timeoutMs: 1000, isolation: 'harness-only', rawDir: '.' },
    '{}',
    'settings.json',
  );
  assert.equal(args[args.indexOf('--setting-sources') + 1], '');
  assert.equal(args[args.indexOf('--settings') + 1], 'settings.json');
  assert.ok(!args.includes('--safe-mode'));
});

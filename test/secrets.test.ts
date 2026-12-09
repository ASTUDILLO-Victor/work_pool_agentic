import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, test } from 'node:test';
import { decide, DEFAULT_EXTRA_TOOLS, type GuardPolicy } from '../src/guard/policy.ts';
import { childEnvironment } from '../src/provider/claude-headless.ts';
import { findSecretCopies, redact, resolveSecrets, SecretError } from '../src/secrets.ts';

let dir: string;
let root: string;
let policy: GuardPolicy;
const FAKE_TOKEN = 'npm_fakeTokenValueForTests0123456789';

before(() => {
  dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'harness-secrets-')));
  root = path.join(dir, 'worktree');
  fs.mkdirSync(path.join(root, 'src'), { recursive: true });
  policy = { version: 1, root, writeAllow: ['**'], writeDeny: [], commands: [], extraTools: DEFAULT_EXTRA_TOOLS, logPath: '' };
});
after(() => fs.rmSync(dir, { recursive: true, force: true }));

describe('secrets', () => {
  test('are read from the file the env file points to', () => {
    const tokenFile = path.join(dir, 'token.txt');
    const envFile = path.join(dir, 'harness.env');
    fs.writeFileSync(tokenFile, `${FAKE_TOKEN}\r\n`);
    fs.writeFileSync(envFile, `HARNESS_NPM_TOKEN_FILE=${tokenFile}\n`);
    assert.deepEqual(resolveSecrets(['NPM_TOKEN'], { HARNESS_ENV_FILE: envFile }), { NPM_TOKEN: FAKE_TOKEN });
    assert.throws(() => resolveSecrets(['NPM_TOKEN'], { HARNESS_ENV_FILE: path.join(dir, 'missing.env') }), SecretError);
    assert.throws(() => resolveSecrets(['AWS_KEY'], { HARNESS_ENV_FILE: envFile }), /Unknown secret/);
  });

  test('redact hides every value before a text is stored', () => {
    assert.equal(redact(`npm error 401 for token ${FAKE_TOKEN}`, { NPM_TOKEN: FAKE_TOKEN }), 'npm error 401 for token <NPM_TOKEN>');
  });

  test('copies of a secret are counted without printing it', () => {
    const scan = path.join(dir, 'scan');
    fs.mkdirSync(path.join(scan, 'node_modules'), { recursive: true });
    fs.writeFileSync(path.join(scan, 'leak.log'), `a ${FAKE_TOKEN} b ${FAKE_TOKEN}`);
    fs.writeFileSync(path.join(scan, 'clean.log'), 'nothing here');
    fs.writeFileSync(path.join(scan, 'node_modules', 'ignored.txt'), FAKE_TOKEN);
    assert.deepEqual(findSecretCopies(FAKE_TOKEN, [scan]), [{ file: path.join(scan, 'leak.log'), count: 2 }]);
  });

  test('the agent environment carries no credential nor harness setting', () => {
    const env = childEnvironment({ PATH: 'p', NPM_TOKEN: 'x', NODE_AUTH_TOKEN: 'x', HARNESS_PG_PASSWORD: 'x', npm_config_userconfig: 'x', NPM_CONFIG__AUTH: 'x', CLAUDECODE: '1' });
    assert.deepEqual(Object.keys(env), ['PATH']);
  });
});

describe('guard and secret files', () => {
  const rule = (tool: string, input: Record<string, unknown>) => decide(policy, { tool_name: tool, tool_input: input, cwd: root }).rule;

  test('files that may hold secrets are never readable, whatever their case or separators', () => {
    assert.equal(rule('Read', { file_path: '.env' }), 'secret-file');
    assert.equal(rule('Read', { file_path: 'src/.ENV' }), 'secret-file');
    assert.equal(rule('Read', { file_path: 'config\\produccion.env' }), 'secret-file');
    assert.equal(rule('Read', { file_path: '.npmrc.docker' }), 'secret-file');
    assert.equal(rule('Read', { file_path: 'environments/ms-inventario.env' }), 'secret-file');
    assert.equal(rule('Read', { file_path: 'npm_token.txt' }), 'secret-file');
    assert.equal(rule('Grep', { pattern: 'PASSWORD', glob: '**/*.env' }), 'secret-file');
    assert.equal(rule('Read', { file_path: 'src/environment.ts' }), 'read-inside-root', 'a source file named like it is fine');
  });

  test('nor writable, even with a scope that allows everything', () => {
    assert.equal(rule('Write', { file_path: '.env' }), 'protected-path');
    assert.equal(rule('Edit', { file_path: 'environments/x.env' }), 'protected-path');
  });
});

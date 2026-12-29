import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, test } from 'node:test';
import { decide, DEFAULT_EXTRA_TOOLS, type GuardPolicy } from '../src/guard/policy.ts';
import { checkEnvironment } from '../src/handlers/context.ts';
import { childEnvironment } from '../src/provider/claude-headless.ts';
import { configuredSecretNames, configuredSecrets, DEFAULT_NPMRC, findSecretCopies, npmrcSecretNames, npmrcTemplate, redact, resolveSecrets, SecretError, secretSourceKey, withoutSecretVariables } from '../src/secrets.ts';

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
    assert.throws(() => resolveSecrets(['AWS_KEY'], { HARNESS_ENV_FILE: envFile }), /HARNESS_SECRET_AWS_KEY_FILE is not set/);
    assert.throws(() => resolveSecrets(['aws-key'], { HARNESS_ENV_FILE: envFile }), /is not a secret name/);
  });

  test('a project uses secrets of its own: NAME comes from the file HARNESS_SECRET_<NAME>_FILE names', () => {
    const keyFile = path.join(dir, 'deploy-key.txt');
    const envFile = path.join(dir, 'own.env');
    fs.writeFileSync(keyFile, 'own-secret-value-123\n');
    fs.writeFileSync(envFile, `HARNESS_SECRET_DEPLOY_KEY_FILE=${keyFile}\nHARNESS_SECRET_MISSING_ONE_FILE=${path.join(dir, 'not-there.txt')}\n`);
    assert.equal(secretSourceKey('DEPLOY_KEY'), 'HARNESS_SECRET_DEPLOY_KEY_FILE');
    assert.equal(secretSourceKey('NPM_TOKEN'), 'HARNESS_NPM_TOKEN_FILE', 'the secrets from before the rule keep their keys');
    assert.deepEqual(resolveSecrets(['DEPLOY_KEY'], { HARNESS_ENV_FILE: envFile }), { DEPLOY_KEY: 'own-secret-value-123' });
    assert.deepEqual(configuredSecrets({ HARNESS_ENV_FILE: envFile }), { DEPLOY_KEY: 'own-secret-value-123' }, 'every one that can be read, to redact what leaves the harness');
  });

  test('the npm configuration defaults to the public registry with a token; a template of its own names its registries and what it needs', () => {
    const tokenFile = path.join(dir, 'npmjs-token.txt');
    const userFile = path.join(dir, 'registry-user.txt');
    const passFile = path.join(dir, 'registry-token.txt');
    const template = path.join(dir, 'npmrc-template');
    const envFile = path.join(dir, 'npmrc.env');
    fs.writeFileSync(tokenFile, FAKE_TOKEN);
    fs.writeFileSync(userFile, 'deploy-user\n');
    fs.writeFileSync(passFile, 'registry-fakeToken-456\r\n');

    fs.writeFileSync(envFile, `HARNESS_NPM_TOKEN_FILE=${tokenFile}\n`);
    assert.equal(npmrcTemplate({ HARNESS_ENV_FILE: envFile }), DEFAULT_NPMRC);
    assert.deepEqual(npmrcSecretNames(DEFAULT_NPMRC), ['NPM_TOKEN']);
    assert.deepEqual(resolveSecrets(['NPMRC'], { HARNESS_ENV_FILE: envFile }), { NPM_TOKEN: FAKE_TOKEN, NPMRC: `//registry.npmjs.org/:_authToken=${FAKE_TOKEN}\n` });

    const registry = '//packages.example.com/api/v4/projects/7/packages/npm/';
    fs.writeFileSync(template, `registry=https://registry.npmjs.org/\r\n@acme:registry=https:${registry}\r\n${registry}:username=\${REGISTRY_USER}\r\n${registry}:_authToken=\${REGISTRY_TOKEN}`);
    fs.writeFileSync(envFile, `HARNESS_NPMRC_FILE=${template}\nHARNESS_SECRET_REGISTRY_USER_FILE=${userFile}\nHARNESS_SECRET_REGISTRY_TOKEN_FILE=${passFile}\n`);
    const env = { HARNESS_ENV_FILE: envFile };
    const text = npmrcTemplate(env);
    assert.ok(!text.includes('\r') && text.endsWith('${REGISTRY_TOKEN}\n'), 'the template keeps its references');
    assert.deepEqual(npmrcSecretNames(text), ['REGISTRY_USER', 'REGISTRY_TOKEN']);

    const resolved = resolveSecrets(['NPMRC'], env);
    assert.deepEqual(Object.keys(resolved).sort(), ['NPMRC', 'REGISTRY_TOKEN', 'REGISTRY_USER']);
    assert.ok(resolved.NPMRC!.includes(`@acme:registry=https:${registry}\n`) && resolved.NPMRC!.includes(`${registry}:username=deploy-user\n`) && resolved.NPMRC!.endsWith(`${registry}:_authToken=registry-fakeToken-456\n`));
    assert.equal(redact('npm error 401 with registry-fakeToken-456', resolved), 'npm error 401 with <REGISTRY_TOKEN>');
  });

  test('an npmrc template that holds a credential is refused, without showing it', () => {
    const template = path.join(dir, 'npmrc-literal');
    const envFile = path.join(dir, 'literal.env');
    fs.writeFileSync(envFile, `HARNESS_NPMRC_FILE=${template}\n`);
    const env = { HARNESS_ENV_FILE: envFile };
    assert.throws(() => npmrcTemplate(env), /HARNESS_NPMRC_FILE does not exist/);
    fs.writeFileSync(template, '//packages.example.com/:_authToken=literal-token-value-789\n');
    assert.throws(() => npmrcTemplate(env), (error: Error) => error instanceof SecretError && /holds a credential/.test(error.message) && !error.message.includes('literal-token-value-789'));
    fs.writeFileSync(template, '//packages.example.com/:_authToken=${REGISTRY_TOKEN}\n');
    assert.throws(() => resolveSecrets(['NPMRC'], env), /HARNESS_SECRET_REGISTRY_TOKEN_FILE is not set/);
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
    const env = childEnvironment({ PATH: 'p', NPM_TOKEN: 'x', NODE_AUTH_TOKEN: 'x', HARNESS_PG_PASSWORD: 'x', HARNESS_SECRET_DEPLOY_KEY_FILE: 'x', NPMRC: 'x', REDMINE_API_KEY: 'x', npm_config_userconfig: 'x', NPM_CONFIG__AUTH: 'x', CLAUDECODE: '1' });
    assert.deepEqual(Object.keys(env), ['PATH']);
  });

  test('a variable named like a secret of this machine reaches neither an agent nor a project\'s commands', () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'harness-secret-names-'));
    try {
      const envFile = path.join(home, 'harness.env');
      fs.writeFileSync(envFile, 'HARNESS_SECRET_KB_TOKEN_FILE=C:/secrets/kb.txt\n');
      // What another tool's installer may leave in the shell the harness is started from.
      const shell = { HARNESS_ENV_FILE: envFile, HARNESS_SECRET_JIRA_API_TOKEN_FILE: 'C:/secrets/jira.txt', PATH: 'p', KB_TOKEN: 'x', kb_token: 'x', JIRA_API_TOKEN: 'x', REDMINE_API_KEY: 'x', NPM_TOKEN: 'x', NPMRC: 'x', OTHER_TOKEN: 'not a secret of this machine' };
      assert.deepEqual(configuredSecretNames(shell).sort(), ['JIRA_API_TOKEN', 'KB_TOKEN', 'NPM_TOKEN', 'REDMINE_API_KEY']);
      assert.deepEqual(Object.keys(withoutSecretVariables(shell, configuredSecretNames(shell))).sort(), ['HARNESS_ENV_FILE', 'HARNESS_SECRET_JIRA_API_TOKEN_FILE', 'OTHER_TOKEN', 'PATH']);
      assert.deepEqual(Object.keys(childEnvironment(shell)).sort(), ['OTHER_TOKEN', 'PATH'], 'an agent gets neither the secrets nor where they are kept');
      assert.deepEqual(Object.keys(checkEnvironment(shell)).sort(), ['HARNESS_ENV_FILE', 'HARNESS_SECRET_JIRA_API_TOKEN_FILE', 'OTHER_TOKEN', 'PATH'], 'a check gets no secret; a setup step that declares one is handed it by name');
    } finally {
      fs.rmSync(home, { recursive: true, force: true });
    }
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

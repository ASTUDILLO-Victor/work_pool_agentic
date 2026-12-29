// Any project is registered from a profile file (WP-ADR-044): reading it, layering files on top,
// its variables and paths, what is refused, and the registration itself over real git repositories.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, afterEach, before, beforeEach, describe, test } from 'node:test';
import type { Pool } from '../src/db/pool.ts';
import { verifyChain } from '../src/events.ts';
import { git } from '../src/git.ts';
import { loadProfileFile, mergeProfiles, ProfileError, profileProblems } from '../src/profile-file.ts';
import { requireProject, upsertProject } from '../src/projects.ts';
import { getResource } from '../src/qa/resources.ts';
import { registerProject } from '../src/register.ts';
import { openTestPool, resetTables } from './helpers/db.ts';

let dir: string;
let dataDir: string;

const BASE = {
  id: 'shop-api',
  repository: { path: 'app', branch: 'main' },
  context: ['A small HTTP API.', 'Tests with node:test.'],
  dev: { checks: [{ command: 'node', args: ['--test'] }], scopeAllow: ['src/**'], scopeDeny: ['src/legacy/**'], risk: 'R1', effort: 'low', budgetUsd: 2, timeoutMinutes: 15 },
  review: { effort: 'low', budgetUsd: 1, timeoutMinutes: 10 },
};

const write = (name: string, content: unknown): string => {
  const file = path.join(dir, name);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, typeof content === 'string' ? content : JSON.stringify(content, null, 2));
  return file;
};

function initRepo(name: string, files: Record<string, string>, branch = 'main'): string {
  const repo = path.join(dir, name);
  for (const [file, content] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(repo, file)), { recursive: true });
    fs.writeFileSync(path.join(repo, file), content);
  }
  git(repo, 'init', '-q', '-b', branch);
  git(repo, 'add', '-A');
  git(repo, '-c', 'user.name=t', '-c', 'user.email=t@example.invalid', 'commit', '-q', '-m', 'first');
  return repo;
}

beforeEach(() => {
  dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'harness-register-')));
  dataDir = path.join(dir, 'data');
});
afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

describe('a project profile file', () => {
  test('is read with its variables replaced and its paths resolved against its own folder', () => {
    const file = write('profiles/shop.json', {
      ...BASE,
      repository: { source: '${SOURCE}', branch: 'development' },
      setup: [{ command: 'npm', args: ['ci', '--userconfig', '${HARNESS_DATA_DIR}/npm/npmrc'], secrets: 'npmrc' }],
      qa: {
        suite: { kind: 'node-test', repo: '../suites/shop-qa', ref: 'HEAD' },
        environment: { resourceId: 'qa-shop', composeFile: 'compose.qa.yaml', port: 45200, readyPath: '/health', versionPath: '/version', readyTimeoutSeconds: 60, overlay: { 'compose.qa.yaml': 'qa/compose.qa.yaml' }, manualNote: 'see ${PROFILE_DIR}/README.md' },
      },
    });
    const { profile, files } = loadProfileFile(file, { dataDir: 'D:\\harness-data', variables: { SOURCE: 'https://git.example.com/shop/api.git' } });
    assert.deepEqual(files, [file]);
    assert.equal(profile.repository.source, 'https://git.example.com/shop/api.git', 'a URL is not a path');
    assert.equal(profile.qa?.suite.repo, path.join(dir, 'suites', 'shop-qa'));
    assert.deepEqual(profile.qa?.environment.overlay, { 'compose.qa.yaml': path.join(dir, 'profiles', 'qa', 'compose.qa.yaml') });
    assert.deepEqual(profile.setup?.[0]?.args, ['ci', '--userconfig', '${HARNESS_DATA_DIR}/npm/npmrc'], 'a setup command gets the data directory when it runs');
    assert.equal((profile.qa?.environment as unknown as { manualNote: string }).manualNote, `see ${path.join(dir, 'profiles').replace(/\\/g, '/')}/README.md`);
  });

  test('layers replace only the keys they name, and their paths are relative to their own folder', () => {
    assert.deepEqual(mergeProfiles({ a: { b: 1, c: [1, 2] }, d: 1 }, { a: { c: [3] }, e: 2 }), { a: { b: 1, c: [3] }, d: 1, e: 2 });
    assert.deepEqual(mergeProfiles({ a: { b: 1, c: 2 }, d: 1 }, { a: { b: null, x: { y: null, z: 1 } }, d: null }), { a: { c: 2, x: { z: 1 } } }, 'null removes a key');

    const base = write('repo-profile/profile.json', { ...BASE, repository: { path: '../app', branch: 'main' } });
    const layer = write('machine/private.json', { tracker: { kind: 'redmine', url: 'https://tracker.example.com', project: 'shop', issueType: 1 }, dev: { risk: 'R2' }, qa: { suite: { kind: 'node-test', repo: 'suite', ref: 'HEAD' }, environment: { resourceId: 'qa-shop', url: 'https://qa.example.com', readyPath: '/health', versionPath: '', readyTimeoutSeconds: 30, manual: { steps: ['Deploy ${COMMIT} of ${BRANCH} and open ${URL}'] } } } });
    const { profile, files } = loadProfileFile(base, { dataDir, layers: [layer] });
    assert.deepEqual(files, [base, layer]);
    assert.equal(profile.repository.path, path.join(dir, 'app'));
    assert.equal(profile.dev.risk, 'R2');
    assert.deepEqual(profile.dev.scopeAllow, ['src/**'], 'the rest of dev stays');
    assert.equal(profile.tracker?.project, 'shop');
    assert.equal(profile.qa?.suite.repo, path.join(dir, 'machine', 'suite'));
    assert.deepEqual(profile.qa?.environment.manual?.steps, ['Deploy ${COMMIT} of ${BRANCH} and open ${URL}'], 'placeholders of each request are left for later');
  });

  test('says everything that is wrong with it at once, in words a person can act on', () => {
    assert.throws(() => loadProfileFile(path.join(dir, 'nope.json'), { dataDir }), /the file does not exist/);
    assert.throws(() => loadProfileFile(write('broken.json', '{ "id": '), { dataDir }), /it is not valid JSON/);

    const file = write('bad.json', {
      id: 'Shop API',
      repository: { path: 'app', source: '${SOURCE}', branch: '' },
      context: [],
      dev: { checks: [], scopeAllow: [], scopeDeny: 'none', risk: 'R9', effort: 'extreme', budgetUsd: 0, timeoutMinutes: 10 },
      qa: { suite: { kind: 'cypress', repo: 'x', ref: 'HEAD' }, environment: { resourceId: 'qa', readyPath: '/', versionPath: '', readyTimeoutSeconds: 10 } },
      tracker: { kind: 'jira', url: 'https://x' },
    });
    assert.throws(() => loadProfileFile(file, { dataDir }), (error: Error) => {
      assert.ok(error instanceof ProfileError);
      const text = error.problems.join('\n');
      for (const expected of [
        'it uses ${SOURCE}, which got no value',
        'id is required',
        'repository needs exactly one of path',
        'repository.branch is required',
        'context is required',
        'dev.effort is low, medium, high, xhigh or max',
        'dev.budgetUsd is a positive number',
        'dev.checks needs at least one command',
        'dev.scopeAllow needs at least one path',
        'dev.scopeDeny is a list of paths',
        'dev.risk is one of R0, R1, R2, R3',
        'review is required',
        'qa.suite.kind is node-test or k0lmena',
        'qa.environment.composeFile is required when the harness deploys',
        'qa.environment.port is required',
        'tracker needs kind (redmine or jira)',
      ]) assert.ok(text.includes(expected), `missing: ${expected}\n${text}`);
      return true;
    });
    assert.deepEqual(profileProblems(BASE), []);
    assert.deepEqual(profileProblems([]), ['it must be a JSON object']);
  });
});

describe('registering a project from its profile', () => {
  let pool: Pool;
  before(async () => {
    pool = await openTestPool();
  });
  after(async () => {
    await pool.end();
  });
  beforeEach(async () => {
    await resetTables(pool);
  });

  const QA = (suite: string) => ({
    suite: { kind: 'node-test', repo: suite, ref: 'HEAD' },
    environment: { resourceId: 'qa-shop', composeFile: 'compose.qa.yaml', port: 45200, readyPath: '/health', versionPath: '/version', readyTimeoutSeconds: 60 },
  });

  test('a local repository is used as it is, with its QA suite pinned and its environment registered', async () => {
    const app = initRepo('app', { 'src/index.js': 'export const one = 1;\n' });
    const suite = initRepo('shop-qa', { 'test/api.test.js': '// cases\n' });
    const file = write('shop.json', { ...BASE, qa: QA('shop-qa') });

    const registered = await registerProject(pool, dataDir, file, new Date());
    assert.equal(registered.id, 'shop-api');
    assert.equal(registered.repo, app);
    assert.equal(registered.sync, null);
    assert.equal(registered.baseSha, git(app, 'rev-parse', 'main'));

    const { profile } = await requireProject(pool, 'shop-api');
    assert.equal(profile.repo, app);
    assert.equal(profile.defaultBranch, 'main');
    assert.equal(profile.upstream, undefined);
    assert.equal(profile.context, 'A small HTTP API.\nTests with node:test.');
    assert.deepEqual(profile.dev.scopeDeny, ['src/legacy/**']);
    assert.equal(profile.setup, undefined);
    assert.equal(profile.qa?.suite.ref, git(suite, 'rev-parse', 'HEAD'), 'HEAD is pinned to the commit the suite has now');
    assert.equal(profile.qa?.suite.repo, suite);
    assert.deepEqual(await getResource(pool, 'qa-shop'), { id: 'qa-shop', projectId: 'shop-api', status: 'AVAILABLE', url: 'http://127.0.0.1:45200', baselineSha: registered.baseSha, deployedSha: null });
    assert.equal((await verifyChain(pool)).ok, true);
  });

  test('a repository of a team is mirrored into a clone of the harness, which follows it by fast-forward', async () => {
    const team = initRepo('team', { 'src/index.js': 'export const one = 1;\n' }, 'development');
    const file = write('shop.json', { ...BASE, repository: { source: '${SOURCE}', ref: 'refs/heads/development', branch: 'development' } });
    const logged: string[] = [];

    const first = await registerProject(pool, dataDir, file, new Date(), (line) => logged.push(line), undefined, { variables: { SOURCE: team } });
    const clone = path.join(dataDir, 'projects', 'shop-api');
    assert.equal(first.repo, clone);
    assert.equal(first.sync?.outcome, 'fast-forward');
    assert.equal(git(clone, 'rev-parse', 'development'), git(team, 'rev-parse', 'development'));
    assert.deepEqual((await requireProject(pool, 'shop-api')).profile.upstream, { source: team, ref: 'refs/heads/development' });
    assert.ok(logged.some((line) => line.startsWith('Creating the harness clone')) && logged.some((line) => line.startsWith('Mirroring development')));

    fs.appendFileSync(path.join(team, 'src', 'index.js'), 'export const two = 2;\n');
    git(team, '-c', 'user.name=t', '-c', 'user.email=t@example.invalid', 'commit', '-q', '-am', 'second');
    const second = await registerProject(pool, dataDir, file, new Date(), undefined, undefined, { variables: { SOURCE: team } });
    assert.equal(second.sync?.outcome, 'fast-forward');
    assert.equal(second.baseSha, git(team, 'rev-parse', 'development'));
    assert.equal((await registerProject(pool, dataDir, file, new Date(), undefined, undefined, { variables: { SOURCE: team } })).sync?.outcome, 'unchanged');
    const { rows } = await pool.query("SELECT count(*)::int AS n FROM events WHERE type = 'project.base_synced' AND project_id = 'shop-api'");
    assert.equal(rows[0].n, 2, 'one event per move of the base');
  });

  test('the tests that already fail on the base branch are recorded, and their files closed to writes', async () => {
    initRepo('app', { 'src/index.js': 'export const one = 1;\n' });
    const file = write('shop.json', { ...BASE, dev: { ...BASE.dev, checks: [{ command: 'node', args: ['--test'] }, { command: 'node', args: ['jest.js'], kind: 'jest-baseline', acceptsPaths: true }] } });
    const asked: string[] = [];
    const registered = await registerProject(pool, dataDir, file, new Date(), undefined, undefined, {
      recordBaseline: async (check, repo) => {
        asked.push(`${check.args.join(' ')} in ${path.basename(repo)}`);
        return ['src/cart.spec.ts > totals > rounds', 'src/cart.spec.ts > totals > taxes', 'src/stock.spec.ts > never negative'];
      },
    });
    assert.deepEqual(asked, ['jest.js in app'], 'only the check that asks for a baseline');
    assert.equal(registered.baselineFailures.length, 3);
    const { dev } = (await requireProject(pool, 'shop-api')).profile;
    assert.equal(dev.checks[0]?.baseline, undefined);
    assert.deepEqual(dev.checks[1]?.baseline, registered.baselineFailures);
    assert.deepEqual(dev.scopeDeny, ['src/legacy/**', 'src/cart.spec.ts', 'src/stock.spec.ts']);
  });

  test('setup commands run with the npm configuration of this machine and only the secrets it references', async () => {
    initRepo('app', { 'src/index.js': 'export const one = 1;\n' });
    const template = write('npmrc-template', '@acme:registry=https://packages.example.com/npm/\n//packages.example.com/npm/:_authToken=${TEST_REGISTRY_TOKEN}\n');
    const token = write('registry-token.txt', 'tok-123\n');
    const marker = path.join(dir, 'setup-ran.txt').replace(/\\/g, '/');
    const script = `if (process.env.TEST_REGISTRY_TOKEN !== 'tok-123') process.exit(2); require('fs').writeFileSync('${marker}', process.argv[1])`;
    const file = write('shop.json', { ...BASE, setup: [{ command: 'node', args: ['-e', script, '${HARNESS_DATA_DIR}/npm/npmrc'], secrets: 'npmrc', timeoutMinutes: 1 }] });
    process.env.HARNESS_NPMRC_FILE = template;
    process.env.HARNESS_SECRET_TEST_REGISTRY_TOKEN_FILE = token;
    try {
      await registerProject(pool, dataDir, file, new Date());
    } finally {
      delete process.env.HARNESS_NPMRC_FILE;
      delete process.env.HARNESS_SECRET_TEST_REGISTRY_TOKEN_FILE;
    }
    const npmrc = path.join(dataDir, 'npm', 'npmrc');
    assert.equal(path.normalize(fs.readFileSync(marker, 'utf8')), npmrc, 'the command got the path of the npm configuration');
    assert.ok(fs.readFileSync(npmrc, 'utf8').includes('${TEST_REGISTRY_TOKEN}') && !fs.readFileSync(npmrc, 'utf8').includes('tok-123'), 'which holds the reference, never the value');
    assert.deepEqual((await requireProject(pool, 'shop-api')).profile.setup?.[0]?.secrets, ['TEST_REGISTRY_TOKEN']);
  });

  test('registering again keeps the tracker a person declared, unless the file declares one', async () => {
    initRepo('app', { 'src/index.js': 'export const one = 1;\n' });
    const file = write('shop.json', BASE);
    const declared = { kind: 'redmine' as const, url: 'https://tracker.example.com', project: 'shop', issueType: 1 };
    const first = await registerProject(pool, dataDir, file, new Date());
    await upsertProject(pool, 'shop-api', { ...first.profile, tracker: declared }, new Date());

    assert.deepEqual((await registerProject(pool, dataDir, file, new Date())).profile.tracker, declared);
    const layer = write('own-tracker.json', { tracker: { ...declared, project: 'shop-bugs' } });
    assert.equal((await registerProject(pool, dataDir, file, new Date(), undefined, undefined, { layers: [layer] })).profile.tracker?.project, 'shop-bugs');
  });

  test('a project declares the template of its tickets, which is checked when it is registered', async () => {
    initRepo('app', { 'src/index.js': 'export const one = 1;\n' });
    write('tickets/bug.md', 'Subject: [{{module}}] {{count}} failing\nPriority: normal\n\n{{#failures}}\n- {{test}}: {{message}}\n{{/failures}}\n');
    const registered = await registerProject(pool, dataDir, write('shop.json', { ...BASE, tickets: { template: 'tickets/bug.md' } }), new Date());
    assert.equal(registered.profile.tickets?.template, path.join(dir, 'tickets', 'bug.md'), 'a template of the project is recorded by its full path');
    assert.equal((await registerProject(pool, dataDir, write('plain.json', BASE), new Date())).profile.tickets, undefined, 'none declared: the one shipped with the harness applies');

    write('tickets/broken.md', 'Subject: {{modul}}\n\n{{#failures}}{{test}}');
    await assert.rejects(registerProject(pool, dataDir, write('broken.json', { ...BASE, tickets: { template: 'tickets/broken.md' } }), new Date()), /tickets\.template \(.*broken\.md\): \{\{#failures\}\} is never closed/);
    write('tickets/unknown.md', 'Subject: {{modul}}\n\nbody');
    await assert.rejects(registerProject(pool, dataDir, write('unknown.json', { ...BASE, tickets: { template: 'tickets/unknown.md' } }), new Date()), /it uses \{\{modul\}\}, which the harness does not provide/);
    await assert.rejects(registerProject(pool, dataDir, write('missing.json', { ...BASE, tickets: { template: 'tickets/nope.md' } }), new Date()), /tickets\.template does not exist/);
    await assert.rejects(registerProject(pool, dataDir, write('shape.json', { ...BASE, tickets: { language: 'es' } }), new Date()), /tickets\.template is the file with the text/);
  });

  test('a repository on a server names its read token, never holds it', () => {
    const onServer = { ...BASE, repository: { source: 'https://git.example.com/team/app.git', branch: 'main', auth: { secret: 'TEAM_READ_TOKEN', user: 'deploy-token-7' } } };
    assert.deepEqual(profileProblems(onServer), []);
    assert.deepEqual(profileProblems({ ...onServer, repository: { ...onServer.repository, auth: { secret: 'TEAM_READ_TOKEN' } } }), [], 'an access token needs no user name');
    const text = (repository: unknown) => profileProblems({ ...BASE, repository }).join('\n');
    assert.match(text({ source: 'https://git.example.com/team/app.git', branch: 'main', auth: { secret: 'glpat-not-a-name' } }), /repository\.auth is \{ secret, user\? \}: the name of the secret with a read token/);
    assert.match(text({ source: 'https://git.example.com/team/app.git', branch: 'main', auth: 'TEAM_READ_TOKEN' }), /repository\.auth is \{ secret, user\? \}/);
    assert.match(text({ source: 'http://git.example.com/team/app.git', branch: 'main', auth: { secret: 'TEAM_READ_TOKEN' } }), /repository\.auth only applies to a repository\.source read over https/);
    assert.match(text({ path: 'app', branch: 'main', auth: { secret: 'TEAM_READ_TOKEN' } }), /repository\.auth only applies to a repository\.source read over https/, 'a local repository takes no token');
  });

  test('a project declares its code host, and the template of what the harness writes there', async () => {
    initRepo('app', { 'src/index.js': 'export const one = 1;\n' });
    write('host/verdict.md', 'QA {{verdict}} on {{commit}}: {{counts}}\n{{#failures}}\n- {{name}}\n{{/failures}}\n');
    const declared = { kind: 'gitlab', url: 'https://gitlab.example.com', project: 'team/shop', feedback: 'comment', feedbackTemplate: 'host/verdict.md', artifacts: { jobs: ['unit-tests'] } };
    const registered = await registerProject(pool, dataDir, write('shop.json', { ...BASE, codeHost: declared }), new Date());
    assert.deepEqual(registered.profile.codeHost, { ...declared, feedbackTemplate: path.join(dir, 'host', 'verdict.md') }, 'a server is registered without being called');
    assert.deepEqual((await registerProject(pool, dataDir, write('quiet.json', { ...BASE, codeHost: { kind: 'gitlab', url: 'https://gitlab.example.com', project: '125' } }), new Date())).profile.codeHost, { kind: 'gitlab', url: 'https://gitlab.example.com', project: '125' }, 'without feedback, nothing will be written there');
    assert.equal((await registerProject(pool, dataDir, write('plain.json', BASE), new Date())).profile.codeHost, undefined);

    write('host/unknown.md', 'QA {{verdict}} by {{reviewer}}\n');
    await assert.rejects(registerProject(pool, dataDir, write('unknown.json', { ...BASE, codeHost: { ...declared, feedbackTemplate: 'host/unknown.md' } }), new Date()), /codeHost\.feedbackTemplate \(.*unknown\.md\): it uses \{\{reviewer\}\}, which the harness does not provide/);
    await assert.rejects(registerProject(pool, dataDir, write('missing.json', { ...BASE, codeHost: { ...declared, feedbackTemplate: 'host/nope.md' } }), new Date()), /codeHost\.feedbackTemplate does not exist/);
    await assert.rejects(registerProject(pool, dataDir, write('wrong.json', { ...BASE, codeHost: { ...declared, feedback: 'always' } }), new Date()), /codeHost\.feedback is none .* or comment/);
  });

  test('a project declares its knowledge base: a folder next to the profile, or a server and the tools to call', async () => {
    initRepo('app', { 'src/index.js': 'export const one = 1;\n' });
    write('kb/how-we-round.md', '# How we round\n\nOnce, when a total is shown.\n');
    write('kb/entry.md', '# {{title}}\n\n{{summary}}\n\n{{#files}}\n- {{path}}\n{{/files}}\n');
    const folder = await registerProject(pool, dataDir, write('shop.json', { ...BASE, knowledge: { kind: 'files', dir: 'kb', recordDir: 'kb/changes', template: 'kb/entry.md', context: { maxEntries: 3 } } }), new Date());
    assert.deepEqual(folder.profile.knowledge, { kind: 'files', dir: path.join(dir, 'kb'), recordDir: path.join(dir, 'kb', 'changes'), template: path.join(dir, 'kb', 'entry.md'), context: { maxEntries: 3 } }, 'its paths are relative to the profile file');
    assert.deepEqual((await requireProject(pool, 'shop-api')).profile.knowledge, folder.profile.knowledge);

    const server = { kind: 'mcp', url: 'https://kb.example.com/mcp', tokenSecret: 'KB_TOKEN', search: { tool: 'search', arguments: { project: 'SHOP', q: '{{query}}', top: '{{limit}}' } }, record: { tool: 'create', arguments: { title: '{{title}}', commits: '{{commitShas}}', text: '{{body}}' }, template: 'kb/entry.md' } };
    const remote = await registerProject(pool, dataDir, write('remote.json', { ...BASE, knowledge: server }), new Date());
    assert.deepEqual(remote.profile.knowledge, { ...server, record: { ...server.record, template: path.join(dir, 'kb', 'entry.md') } }, 'a server is registered without being called, and the profile names its token, never holds it');
    assert.equal((await registerProject(pool, dataDir, write('plain.json', BASE), new Date())).profile.knowledge, undefined, 'none declared: the project works from its code and context');

    await assert.rejects(registerProject(pool, dataDir, write('nodir.json', { ...BASE, knowledge: { kind: 'files', dir: 'nope' } }), new Date()), /knowledge\.dir is not a folder/);
    await assert.rejects(registerProject(pool, dataDir, write('notemplate.json', { ...BASE, knowledge: { kind: 'files', dir: 'kb', template: 'kb/nope.md' } }), new Date()), /the template of knowledge base entries does not exist/);
    write('kb/unknown.md', '# {{title}}\n\nBy {{author}}\n');
    await assert.rejects(registerProject(pool, dataDir, write('unknown.json', { ...BASE, knowledge: { kind: 'files', dir: 'kb', template: 'kb/unknown.md' } }), new Date()), /it uses \{\{author\}\}, which the harness does not provide/);
    await assert.rejects(registerProject(pool, dataDir, write('noquery.json', { ...BASE, knowledge: { ...server, search: { tool: 'search', arguments: { q: 'fixed' } } } }), new Date()), /knowledge\.search\.arguments must use \{\{query\}\}/);
    await assert.rejects(registerProject(pool, dataDir, write('clear.json', { ...BASE, knowledge: { ...server, url: 'http://kb.example.com/mcp' } }), new Date()), /knowledge\.url must be https/);
  });

  test('a repository, a branch or a suite that is not there stops the registration before anything is recorded', async () => {
    const file = write('shop.json', BASE);
    await assert.rejects(registerProject(pool, dataDir, file, new Date()), /is not a git repository/);

    initRepo('app', { 'src/index.js': 'export const one = 1;\n' });
    await assert.rejects(registerProject(pool, dataDir, write('other-branch.json', { ...BASE, repository: { path: 'app', branch: 'release' } }), new Date()), /has no branch release/);
    await assert.rejects(registerProject(pool, dataDir, write('no-suite.json', { ...BASE, qa: QA('missing-suite') }), new Date()), /qa\.suite\.repo is not a git repository/);
    assert.equal((await pool.query('SELECT count(*)::int AS n FROM projects')).rows[0].n, 0);
  });
});

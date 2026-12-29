import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, test } from 'node:test';
import { git, headSha } from '../src/git.ts';
import { findSecretCopies } from '../src/secrets.ts';
import { defaultUpstreamRef, mirrorRef, readEnvironment, syncMirror, upstreamHead, UpstreamError, type Upstream } from '../src/upstream.ts';
import { logFileIn, publish, startGitServer, type GitServer } from './helpers/git-server.ts';

// The source plays the developer's copy: its local `development` is stale, and its remote-tracking
// ref `origin/development` is what GitLab had at its last fetch.
let dir: string;
let source: string;
let clone: string;
let upstream: Upstream;

function commitIn(repo: string, file: string, text: string): string {
  fs.writeFileSync(path.join(repo, file), text);
  git(repo, 'add', '-A');
  git(repo, 'commit', '-q', '-m', `edit ${file}`);
  return headSha(repo);
}

/** Moves the source's remote-tracking ref, as a `git fetch` in the developer's copy would. */
function gitlabAdvances(text: string): string {
  git(source, 'checkout', '-q', '--detach', 'refs/remotes/origin/development');
  const sha = commitIn(source, 'app.txt', text);
  git(source, 'update-ref', 'refs/remotes/origin/development', sha);
  git(source, 'checkout', '-q', 'feature');
  return sha;
}

const refsOf = (repo: string): string => git(repo, 'for-each-ref', '--format=%(refname) %(objectname)');

beforeEach(() => {
  dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'harness-upstream-')));
  source = path.join(dir, 'source');
  clone = path.join(dir, 'clone');
  fs.mkdirSync(source);
  git(source, 'init', '-q', '-b', 'development');
  commitIn(source, 'app.txt', 'v1\n');
  git(source, 'update-ref', 'refs/remotes/origin/development', headSha(source));
  git(source, 'checkout', '-q', '-b', 'feature');
  commitIn(source, 'mine.txt', 'work in progress\n');
  gitlabAdvances('v2\n');
  fs.mkdirSync(clone);
  git(clone, 'init', '-q', '-b', 'development');
  upstream = { source, ref: 'refs/remotes/origin/development' };
});
afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

describe('mirror of the team branch (WP-ADR-032)', () => {
  test('a new clone takes the remote-tracking ref of the source, not its stale local branch', () => {
    const before = refsOf(source);
    const sync = syncMirror(clone, upstream, 'development');

    const gitlab = headSha(source, 'refs/remotes/origin/development');
    assert.equal(sync.outcome, 'fast-forward');
    assert.equal(sync.from, null);
    assert.equal(sync.to, gitlab);
    assert.notEqual(gitlab, headSha(source, 'development'), 'the local branch of the source is stale');
    assert.equal(headSha(clone, 'development'), gitlab);
    assert.equal(git(clone, 'rev-parse', '--abbrev-ref', 'HEAD'), 'development', 'the mirrored branch is checked out');
    assert.equal(fs.readFileSync(path.join(clone, 'app.txt'), 'utf8'), 'v2\n');
    assert.match(sync.upstreamDate, /^\d{4}-\d{2}-\d{2}T/);
    assert.equal(headSha(clone, mirrorRef('development')), gitlab);
    assert.equal(git(clone, 'branch', '--format=%(refname:short)'), 'development', 'none of the developer branches come along');
    assert.equal(refsOf(source), before, 'the source is never written');
  });

  test('when GitLab moves, the branch fast-forwards; with no change it stays', () => {
    syncMirror(clone, upstream, 'development');
    const next = gitlabAdvances('v3\n');

    const moved = syncMirror(clone, upstream, 'development');
    assert.equal(moved.outcome, 'fast-forward');
    assert.equal(headSha(clone, 'development'), next);
    assert.equal(fs.readFileSync(path.join(clone, 'app.txt'), 'utf8'), 'v3\n');

    const again = syncMirror(clone, upstream, 'development');
    assert.equal(again.outcome, 'unchanged');
    assert.equal(again.from, next);
  });

  test('local commits on the base branch are never replaced unless asked, and then they are tagged first', () => {
    syncMirror(clone, upstream, 'development');
    const local = commitIn(clone, 'local.txt', 'merged by a person before WP-ADR-032\n');
    const next = gitlabAdvances('v3\n');

    assert.throws(() => syncMirror(clone, upstream, 'development'), /has 1 commit\(s\) that refs\/remotes\/origin\/development .* does not have/);
    assert.equal(headSha(clone, 'development'), local, 'untouched after the refusal');

    const reset = syncMirror(clone, upstream, 'development', { resetTag: 'harness/pre-mirror-test' });
    assert.equal(reset.outcome, 'reset');
    assert.equal(reset.from, local);
    assert.equal(reset.keptAs, 'harness/pre-mirror-test');
    assert.equal(headSha(clone, 'development'), next);
    assert.equal(headSha(clone, 'refs/tags/harness/pre-mirror-test'), local, 'the old head stays reachable');
    assert.equal(fs.existsSync(path.join(clone, 'local.txt')), false);
  });

  test('uncommitted changes to tracked files stop the move', () => {
    syncMirror(clone, upstream, 'development');
    gitlabAdvances('v3\n');
    fs.writeFileSync(path.join(clone, 'app.txt'), 'edited by hand\n');

    assert.throws(() => syncMirror(clone, upstream, 'development'), /uncommitted changes to tracked files/);
    assert.equal(fs.readFileSync(path.join(clone, 'app.txt'), 'utf8'), 'edited by hand\n');
  });
});

describe('a source on a server that asks who is reading (WP-ADR-052)', () => {
  const TOKEN = 'read-only-token-for-tests-0123456789';
  const USER = 'deploy-token-7';
  let server: GitServer | null = null;
  let bare: string;
  let saved: string | undefined;

  beforeEach(() => {
    bare = path.join(dir, 'server.git');
    publish(source, bare, { 'refs/heads/development': headSha(source, 'refs/remotes/origin/development') });
    fs.writeFileSync(path.join(dir, 'token.txt'), `${TOKEN}\n`);
    saved = process.env.HARNESS_SECRET_TEAM_READ_TOKEN_FILE;
    // The token of this machine is never used here: the tests read a server of their own with a made-up one.
    process.env.HARNESS_SECRET_TEAM_READ_TOKEN_FILE = path.join(dir, 'token.txt');
  });
  afterEach(async () => {
    if (saved === undefined) delete process.env.HARNESS_SECRET_TEAM_READ_TOKEN_FILE;
    else process.env.HARNESS_SECRET_TEAM_READ_TOKEN_FILE = saved;
    await server?.stop();
    server = null;
  });

  test('the token goes as a header for that server only, through the environment, and never borrows the person\'s credentials', () => {
    const shell = { ...process.env, GIT_TRACE: '1', GIT_CURL_VERBOSE: '1', GIT_CONFIG_COUNT: '1', GIT_CONFIG_KEY_0: 'credential.helper', GIT_CONFIG_VALUE_0: 'store' };
    const open = readEnvironment({ source: 'https://git.example.com/team/app.git' }, shell);
    assert.deepEqual([open.env.GIT_CONFIG_COUNT, open.env.GIT_CONFIG_KEY_0, open.env.GIT_CONFIG_VALUE_0, open.env.GIT_CONFIG_KEY_1, open.env.GIT_CONFIG_VALUE_1], ['2', 'credential.helper', '', 'core.askPass', '']);
    assert.deepEqual([open.env.GIT_TERMINAL_PROMPT, open.env.GCM_INTERACTIVE, open.env.GIT_TRACE, open.env.GIT_CURL_VERBOSE], ['0', 'never', undefined, undefined], 'no prompt, and nothing that would print what is sent');

    const signed = readEnvironment({ source: 'https://git.example.com/team/app.git', auth: { secret: 'TEAM_READ_TOKEN', user: USER } }, shell);
    const basic = Buffer.from(`${USER}:${TOKEN}`).toString('base64');
    assert.deepEqual([signed.env.GIT_CONFIG_COUNT, signed.env.GIT_CONFIG_KEY_2, signed.env.GIT_CONFIG_VALUE_2], ['3', 'http.https://git.example.com/.extraHeader', `Authorization: Basic ${basic}`]);
    assert.equal(signed.hide(`fatal: ${TOKEN} and ${basic} were sent`), 'fatal: <TEAM_READ_TOKEN> and <TEAM_READ_TOKEN> were sent');
    assert.equal(readEnvironment({ source: 'https://git.example.com/team/app.git', auth: { secret: 'TEAM_READ_TOKEN' } }, shell).env.GIT_CONFIG_VALUE_2, `Authorization: Basic ${Buffer.from(`oauth2:${TOKEN}`).toString('base64')}`, 'an access token goes with the user name the server expects for one');

    assert.throws(() => readEnvironment({ source: 'http://git.example.com/team/app.git', auth: { secret: 'TEAM_READ_TOKEN' } }, shell), /only goes over https/);
    assert.throws(() => readEnvironment({ source, auth: { secret: 'TEAM_READ_TOKEN' } }, shell), UpstreamError, 'a local copy takes no token');
    assert.throws(() => readEnvironment({ source: 'https://git.example.com/team/app.git', auth: { secret: 'NOT_CONFIGURED_HERE' } }, shell), /HARNESS_SECRET_NOT_CONFIGURED_HERE_FILE is not set/);
    assert.equal(defaultUpstreamRef('https://git.example.com/team/app.git', 'main'), 'refs/heads/main');
    assert.equal(defaultUpstreamRef('git@git.example.com:team/app.git', 'main'), 'refs/heads/main');
    assert.equal(defaultUpstreamRef(source, 'main'), 'refs/remotes/origin/main', 'in a local copy, the team\'s branch is its remote-tracking ref');
  });

  test('with the read token the base mirrors the server; the token is in no address and in no file of the clone', async () => {
    server = await startGitServer(bare, logFileIn(dir), { user: USER, token: TOKEN });
    const onServer: Upstream = { source: server.url, ref: 'refs/heads/development', auth: { secret: 'TEAM_READ_TOKEN', user: USER } };
    const head = headSha(source, 'refs/remotes/origin/development');

    const sync = syncMirror(clone, onServer, 'development');
    assert.deepEqual([sync.outcome, sync.to], ['fast-forward', head]);
    assert.equal(fs.readFileSync(path.join(clone, 'app.txt'), 'utf8'), 'v2\n');
    assert.equal(upstreamHead(clone, onServer, 'refs/heads/development'), head);
    assert.equal(upstreamHead(clone, onServer, 'refs/heads/not-there'), null);

    const asked = server.requests();
    assert.ok(asked.length > 0 && asked.every((request) => request.signed === 'yes'), 'every request carried the token');
    assert.ok(asked.every((request) => !`${request.path}${request.query}`.includes(TOKEN)), 'never in an address');
    for (const secret of [TOKEN, Buffer.from(`${USER}:${TOKEN}`).toString('base64')]) assert.equal(findSecretCopies(secret, [clone, path.join(clone, '.git')]).length, 0, 'neither in the files of the clone nor in its git folder');
    assert.ok(!/\[remote |extraheader|credential/i.test(fs.readFileSync(path.join(clone, '.git', 'config'), 'utf8')), 'the clone keeps no remote and no credential setting');
  });

  test('without the token, or with another one, the read fails at once and says why, without asking anyone', async () => {
    server = await startGitServer(bare, logFileIn(dir), { user: USER, token: TOKEN });
    const started = Date.now();
    assert.throws(() => syncMirror(clone, { source: server!.url, ref: 'refs/heads/development' }, 'development'), (error: unknown) => error instanceof UpstreamError && /The source asks who is reading: name a read token in the profile, as repository\.auth/.test(error.message));
    fs.writeFileSync(path.join(dir, 'token.txt'), 'another-token-000000000000\n');
    assert.throws(() => upstreamHead(clone, { source: server!.url, auth: { secret: 'TEAM_READ_TOKEN', user: USER } }, 'refs/heads/development'), (error: unknown) => {
      assert.ok(error instanceof UpstreamError);
      assert.match(error.message, /The read token named TEAM_READ_TOKEN was not accepted/);
      assert.ok(!error.message.includes('another-token-000000000000') && !error.message.includes(Buffer.from(`${USER}:another-token-000000000000`).toString('base64')));
      return true;
    });
    assert.ok(Date.now() - started < 60_000, 'nothing waited for a person');
    assert.ok(server.requests().some((request) => request.signed === 'no') && server.requests().some((request) => request.signed === 'wrong'));
    assert.equal(git(clone, 'for-each-ref'), '', 'nothing was fetched');
  });
});

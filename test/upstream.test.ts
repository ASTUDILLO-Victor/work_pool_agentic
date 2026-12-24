import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, test } from 'node:test';
import { git, headSha } from '../src/git.ts';
import { mirrorRef, syncMirror, type Upstream } from '../src/upstream.ts';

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

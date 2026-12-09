// Git operations the harness runs itself (never the agent): worktrees, commits, diffs.
// Always with the harness identity and without line-ending conversion.
import { execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';

export function git(cwd: string, ...args: string[]): string {
  return execFileSync(
    'git',
    ['-c', 'user.name=harness', '-c', 'user.email=harness@localhost', '-c', 'core.autocrlf=false', ...args],
    { cwd, encoding: 'utf8', windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'], maxBuffer: 64 * 1024 * 1024 },
  ).trimEnd();
}

const lines = (output: string): string[] => (output ? output.split(/\r?\n/).filter(Boolean) : []);

export function headSha(cwd: string, ref = 'HEAD'): string {
  return git(cwd, 'rev-parse', ref);
}

export function branchExists(repo: string, branch: string): boolean {
  try {
    git(repo, 'rev-parse', '--verify', '--quiet', `refs/heads/${branch}`);
    return true;
  } catch {
    return false;
  }
}

/** Removes a worktree left by an earlier attempt of the same item, and its branch when asked. */
export function removeWorktree(repo: string, dir: string, branch?: string): void {
  if (fs.existsSync(dir)) {
    try {
      git(repo, 'worktree', 'remove', '--force', dir);
    } catch {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }
  git(repo, 'worktree', 'prune');
  if (branch && branchExists(repo, branch)) git(repo, 'branch', '-D', branch);
}

/** A worktree on a new branch from `from`, or detached at `from` when no branch is given. */
export function addWorktree(repo: string, dir: string, options: { from: string; branch?: string }): void {
  if (options.branch) git(repo, 'worktree', 'add', '-q', '-b', options.branch, dir, options.from);
  else git(repo, 'worktree', 'add', '-q', '--detach', dir, options.from);
}

/** Files changed in the working tree, modified or new, relative to the worktree root. */
export function changedFiles(cwd: string): string[] {
  const modified = lines(git(cwd, 'diff', '--name-only', '--ignore-cr-at-eol', 'HEAD'));
  const added = lines(git(cwd, 'ls-files', '--others', '--exclude-standard'));
  return [...new Set([...modified, ...added])].sort();
}

export function commitAll(cwd: string, message: string): string {
  git(cwd, 'add', '-A');
  git(cwd, 'commit', '-q', '-m', message);
  return headSha(cwd);
}

export function diffText(repo: string, base: string, head: string): string {
  return git(repo, 'diff', '--no-color', `${base}..${head}`);
}

export function sha256(text: string): string {
  return crypto.createHash('sha256').update(text).digest('hex');
}

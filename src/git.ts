// Git operations the harness runs itself (never the agent): worktrees, commits, diffs.
// Always with the harness identity and without line-ending conversion.
import { execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

const IDENTITY = ['-c', 'user.name=harness', '-c', 'user.email=harness@localhost', '-c', 'core.autocrlf=false'];

/**
 * Git does not wait for a lock another process holds: it fails at once. Several workers share each
 * repository (worktrees, branches, packed refs, a background gc), so that failure is expected and
 * transient. A command that fails on a lock changed nothing, so it can run again.
 */
export function isLockContention(stderr: string): boolean {
  return /\.lock'?: File exists|Another git process seems to be running/i.test(stderr);
}

const LOCK_ATTEMPTS = 6;
const sleepSync = (ms: number): void => {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
};

/** Runs a git command again, after 0.25 s, 0.5 s, ... up to about 8 s in all, while another process holds one of its locks. */
function retryOnLock<T>(run: () => T): T {
  for (let attempt = 1; ; attempt++) {
    try {
      return run();
    } catch (error) {
      const stderr = `${String((error as { stderr?: unknown }).stderr ?? '')}\n${(error as Error).message}`;
      if (attempt >= LOCK_ATTEMPTS || !isLockContention(stderr)) throw error;
      sleepSync(250 * 2 ** (attempt - 1));
    }
  }
}

export function git(cwd: string, ...args: string[]): string {
  return retryOnLock(() => execFileSync('git', [...IDENTITY, ...args], { cwd, encoding: 'utf8', windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'], maxBuffer: 64 * 1024 * 1024 })).trimEnd();
}

/**
 * The same, with a given environment and a time limit: for commands that talk to another machine. A
 * credential reaches git through that environment, as configuration, and never as an argument, which
 * any process of the machine could read.
 */
export function gitRemote(cwd: string, env: NodeJS.ProcessEnv, ...args: string[]): string {
  return retryOnLock(() => execFileSync('git', [...IDENTITY, ...args], { cwd, env, encoding: 'utf8', windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'], maxBuffer: 64 * 1024 * 1024, timeout: 10 * 60_000 })).trimEnd();
}

/**
 * The same, as raw bytes in and out: for patches, whose last line and file encodings must survive
 * untouched (git() trims its output and decodes it as UTF-8).
 */
export function gitBytes(cwd: string, args: string[], input?: Buffer): Buffer {
  return retryOnLock(() => execFileSync('git', [...IDENTITY, ...args], { cwd, windowsHide: true, input, stdio: [input ? 'pipe' : 'ignore', 'pipe', 'pipe'], maxBuffer: 256 * 1024 * 1024 }));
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

/**
 * Removes a worktree left by an earlier attempt of the same item, and its branch when asked.
 * On Windows, Docker Desktop keeps a handle on a folder it used as build context while the environment
 * runs, so the folder itself may refuse to go: git still forgets the worktree, and an empty leftover
 * folder is harmless, so that case is not an error.
 */
export function removeWorktree(repo: string, dir: string, branch?: string): void {
  if (fs.existsSync(dir)) {
    try {
      git(repo, 'worktree', 'remove', '--force', dir);
    } catch {
      try {
        fs.rmSync(dir, { recursive: true, force: true });
      } catch {
        // Locked by another process; see above.
      }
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

/** Lines added plus removed in the working tree, new files included (binary files count 0). */
export function diffLineCount(cwd: string): number {
  let total = 0;
  for (const line of lines(git(cwd, 'diff', '--numstat', '--ignore-cr-at-eol', 'HEAD'))) {
    const [added = '0', removed = '0'] = line.split('\t');
    total += (Number(added) || 0) + (Number(removed) || 0);
  }
  for (const file of lines(git(cwd, 'ls-files', '--others', '--exclude-standard'))) {
    const content = fs.readFileSync(path.join(cwd, file), 'utf8');
    total += content === '' ? 0 : content.split('\n').length - (content.endsWith('\n') ? 1 : 0);
  }
  return total;
}

export function commitAll(cwd: string, message: string): string {
  git(cwd, 'add', '-A');
  git(cwd, 'commit', '-q', '-m', message);
  return headSha(cwd);
}

/** Content of a file at a commit, or null when the file does not exist there. */
export function fileAt(cwd: string, commit: string, file: string): string | null {
  try {
    return git(cwd, 'show', `${commit}:${file}`);
  } catch {
    return null;
  }
}

/** Whether a file or folder exists at a ref. */
export function existsAt(cwd: string, ref: string, target: string): boolean {
  try {
    git(cwd, 'cat-file', '-e', `${ref}:${target}`);
    return true;
  } catch {
    return false;
  }
}

/** Files under a folder at a commit, relative to the repository root. */
export function filesAt(cwd: string, commit: string, folder: string): string[] {
  return lines(git(cwd, 'ls-tree', '-r', '--name-only', commit, '--', folder));
}

export function diffText(repo: string, base: string, head: string): string {
  return git(repo, 'diff', '--no-color', `${base}..${head}`);
}

export function sha256(text: string): string {
  return crypto.createHash('sha256').update(text).digest('hex');
}

// Starts the git server of git-http-server.ts as a process, and reads what it was asked.
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { git } from '../../src/git.ts';

const SCRIPT = fileURLToPath(new URL('./git-http-server.ts', import.meta.url));

export interface GitServer {
  /** The address of the repository, as a profile would name it. */
  url: string;
  /** Every request so far: its path and query, and how it was signed. */
  requests: () => Array<{ path: string; query: string; signed: 'no' | 'yes' | 'wrong' }>;
  stop: () => Promise<void>;
}

/** A bare repository that holds `ref` of a working repository, ready to be read as files. */
export function publish(work: string, bare: string, refs: Record<string, string>): void {
  if (!fs.existsSync(bare)) {
    fs.mkdirSync(bare, { recursive: true });
    git(bare, 'init', '-q', '--bare');
  }
  for (const [ref, sha] of Object.entries(refs)) git(work, 'push', '-q', '--force', bare, `${sha}:${ref}`);
  // What a server does on every push, so that its refs and packs can be read as plain files.
  git(bare, 'update-server-info');
}

export async function startGitServer(bare: string, logFile: string, sign?: { user: string; token: string }): Promise<GitServer> {
  const prefix = '/team/app.git';
  fs.writeFileSync(logFile, '');
  const child = spawn(process.execPath, [SCRIPT, bare, prefix, logFile, ...(sign ? [sign.user, sign.token] : [])], { stdio: ['ignore', 'pipe', 'inherit'], windowsHide: true });
  const port = await new Promise<number>((resolve, reject) => {
    let output = '';
    child.stdout.on('data', (chunk: Buffer) => {
      output += chunk.toString('utf8');
      const found = /listening (\d+)/.exec(output);
      if (found) resolve(Number(found[1]));
    });
    child.once('exit', (code) => reject(new Error(`the git server stopped before listening (exit ${code})`)));
    child.once('error', reject);
  });
  return {
    url: `http://127.0.0.1:${port}${prefix}`,
    requests: () => fs.readFileSync(logFile, 'utf8').split('\n').filter(Boolean).map((line) => JSON.parse(line) as { path: string; query: string; signed: 'no' | 'yes' | 'wrong' }),
    stop: () => new Promise<void>((resolve) => {
      child.once('exit', () => resolve());
      child.kill();
    }),
  };
}

export const logFileIn = (dir: string): string => path.join(dir, 'git-server.log');

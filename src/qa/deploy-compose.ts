// Deployment adapter for Docker Compose (WP-ADR-006): the stack is ours, so the harness deploys an
// exact commit itself and reaches MACHINE_VERIFIED without a person in the loop.
import { addWorktree, removeWorktree } from '../git.ts';
import { runProcess } from '../process.ts';
import type { DeployAdapter, DeployResult, Environment, Verification } from './adapters.ts';

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

async function getJson(url: string, timeoutMs = 3000): Promise<{ status: number; body: unknown } | null> {
  try {
    const response = await fetch(url, { signal: AbortSignal.timeout(timeoutMs) });
    const text = await response.text();
    let body: unknown = text;
    try {
      body = JSON.parse(text);
    } catch {
      // Not JSON: keep the text.
    }
    return { status: response.status, body };
  } catch {
    return null;
  }
}

export class ComposeDeployAdapter implements DeployAdapter {
  readonly name = 'docker-compose';

  private compose(environment: Environment, cwd: string, args: string[], commit = 'unknown', timeoutMs = 10 * 60_000) {
    return runProcess('docker', ['compose', '-p', environment.resourceId, '-f', environment.composeFile, ...args], {
      cwd,
      timeoutMs,
      env: { ...process.env, APP_COMMIT: commit, QA_PORT: String(environment.port) },
    });
  }

  async deploy(environment: Environment, repo: string, commit: string, workDir: string): Promise<DeployResult> {
    // A clean checkout of exactly that commit is the build context: nothing else can leak into the image.
    removeWorktree(repo, workDir);
    addWorktree(repo, workDir, { from: commit });
    const result = await this.compose(environment, workDir, ['up', '-d', '--build', '--wait', '--wait-timeout', String(environment.readyTimeoutSeconds)], commit);
    removeWorktree(repo, workDir);
    return { ok: result.exitCode === 0 && !result.timedOut, durationMs: result.durationMs, outputTail: `${result.stdout}\n${result.stderr}`.trim().slice(-3000) };
  }

  async verify(environment: Environment, commit: string): Promise<Verification> {
    const deadline = Date.now() + environment.readyTimeoutSeconds * 1000;
    let ready = false;
    while (Date.now() < deadline) {
      const response = await getJson(`${environment.url}${environment.readyPath}`);
      if (response?.status === 200) {
        ready = true;
        break;
      }
      await sleep(1000);
    }
    if (!ready) return { ready, level: 'UNVERIFIED', reportedCommit: null, version: null };
    const version = await getJson(`${environment.url}${environment.versionPath}`);
    const reported = typeof (version?.body as { commit?: unknown } | undefined)?.commit === 'string' ? (version!.body as { commit: string }).commit : null;
    return { ready, level: reported === commit ? 'MACHINE_VERIFIED' : 'UNVERIFIED', reportedCommit: reported, version: version?.body ?? null };
  }

  async healthy(environment: Environment): Promise<boolean> {
    return (await getJson(`${environment.url}${environment.readyPath}`))?.status === 200;
  }

  async logs(environment: Environment): Promise<string> {
    const result = await runProcess('docker', ['compose', '-p', environment.resourceId, 'logs', '--no-color', '--tail', '500'], { cwd: process.cwd(), timeoutMs: 60_000 });
    return `${result.stdout}\n${result.stderr}`.trim();
  }
}

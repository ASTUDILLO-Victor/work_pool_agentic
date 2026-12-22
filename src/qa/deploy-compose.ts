// Deployment adapter for Docker Compose (WP-ADR-006): the stack is ours, so the harness deploys an
// exact commit itself. With a version endpoint it reaches MACHINE_VERIFIED; for a service without one,
// the image the harness built carries the commit as a label and the running container is checked
// against it (ARTIFACT_VERIFIED, WP-ADR-020).
import fs from 'node:fs';
import path from 'node:path';
import { REPO_ROOT } from '../config.ts';
import { addWorktree, removeWorktree } from '../git.ts';
import { runProcess } from '../process.ts';
import { redact, resolveSecrets } from '../secrets.ts';
import type { DeployAdapter, DeployResult, Environment, Verification } from './adapters.ts';

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
export const REVISION_LABEL = 'org.opencontainers.image.revision';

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

/** The `docker compose` arguments that deploy the environment. */
export function upArguments(environment: Environment): string[] {
  const fresh = environment.recreate ? ['--force-recreate', '--renew-anon-volumes'] : [];
  return ['up', '-d', '--build', ...fresh, '--wait', '--wait-timeout', String(environment.readyTimeoutSeconds)];
}

export class ComposeDeployAdapter implements DeployAdapter {
  readonly name = 'docker-compose';

  private async compose(environment: Environment, cwd: string, args: string[], commit = 'unknown') {
    const secrets = resolveSecrets(environment.buildSecrets ?? []);
    const result = await runProcess('docker', ['compose', '-p', environment.resourceId, '-f', environment.composeFile, ...args], {
      cwd,
      timeoutMs: (environment.deployTimeoutMinutes ?? 10) * 60_000,
      env: { ...process.env, APP_COMMIT: commit, QA_PORT: String(environment.port), ...secrets },
    });
    return { ...result, output: redact(`${result.stdout}\n${result.stderr}`.trim(), secrets) };
  }

  async deploy(environment: Environment, repo: string, commit: string, workDir: string): Promise<DeployResult> {
    // A clean checkout of exactly that commit is the build context, plus the harness's own build files.
    removeWorktree(repo, workDir);
    addWorktree(repo, workDir, { from: commit });
    for (const [target, source] of Object.entries(environment.overlay ?? {})) {
      const destination = path.join(workDir, target);
      fs.mkdirSync(path.dirname(destination), { recursive: true });
      fs.copyFileSync(path.join(REPO_ROOT, source), destination);
    }
    const result = await this.compose(environment, workDir, upArguments(environment), commit);
    removeWorktree(repo, workDir);
    return { ok: result.exitCode === 0 && !result.timedOut, durationMs: result.durationMs, outputTail: result.output.slice(-3000) };
  }

  private async waitReady(environment: Environment): Promise<boolean> {
    const deadline = Date.now() + environment.readyTimeoutSeconds * 1000;
    while (Date.now() < deadline) {
      if ((await getJson(`${environment.url}${environment.readyPath}`))?.status === 200) return true;
      await sleep(1000);
    }
    return false;
  }

  /** The commit label of the image the given compose service is running, or null. */
  async runningRevision(environment: Environment): Promise<string | null> {
    const service = environment.service ?? 'app';
    const container = await runProcess('docker', ['compose', '-p', environment.resourceId, 'ps', '-q', service], { cwd: process.cwd(), timeoutMs: 60_000 });
    const id = container.stdout.trim().split(/\r?\n/)[0];
    if (!id) return null;
    const label = await runProcess('docker', ['inspect', '--format', `{{index .Config.Labels "${REVISION_LABEL}"}}`, id], { cwd: process.cwd(), timeoutMs: 60_000 });
    const value = label.stdout.trim();
    return label.exitCode === 0 && value && value !== '<no value>' ? value : null;
  }

  async verify(environment: Environment, commit: string): Promise<Verification> {
    const ready = await this.waitReady(environment);
    if (!ready) return { ready, level: 'UNVERIFIED', reportedCommit: null, version: null };
    if (environment.verification === 'image-label') {
      const revision = await this.runningRevision(environment);
      return { ready, level: revision === commit ? 'ARTIFACT_VERIFIED' : 'UNVERIFIED', reportedCommit: revision, version: { imageRevision: revision } };
    }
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

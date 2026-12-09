// A throwaway project for flow tests: a git repository made from the spike fixture (a library
// whose slugify fails two tests) and a registered profile pointing at it.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Pool } from '../../src/db/pool.ts';
import { git } from '../../src/git.ts';
import type { HandlerContext } from '../../src/handlers/context.ts';
import { upsertProject, type ProjectProfile } from '../../src/projects.ts';
import type { Provider } from '../../src/provider/types.ts';
import type { WorkItemEnvelope } from '../../src/queue.ts';

const FIXTURE = fileURLToPath(new URL('../../spike/fixture/', import.meta.url));

export const FIXED_SLUGIFY = [
  'export function slugify(text) {',
  "  return text.normalize('NFD').replace(/[\\u0300-\\u036f]/g, '').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '');",
  '}',
  '',
].join('\n');

export interface TestProject {
  dir: string;
  repo: string;
  dataDir: string;
  profile: ProjectProfile;
  cleanup: () => void;
}

export async function makeProject(pool: Pool, id = 'demo', overrides: Partial<ProjectProfile> = {}): Promise<TestProject> {
  const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'harness-flow-')));
  const repo = path.join(dir, 'repo');
  const dataDir = path.join(dir, 'data');
  fs.cpSync(FIXTURE, repo, { recursive: true });
  git(repo, 'init', '-q', '-b', 'main');
  git(repo, 'add', '-A');
  git(repo, 'commit', '-q', '-m', 'fixture');
  const profile: ProjectProfile = {
    repo,
    defaultBranch: 'main',
    context: 'A tiny JavaScript library. ES modules, no dependencies, tests with node:test.',
    dev: { checks: [{ command: 'node', args: ['--test'] }], scopeAllow: ['src/**'], scopeDeny: ['test/**'], risk: 'R1', effort: 'low', budgetUsd: 1, timeoutMinutes: 10 },
    review: { effort: 'low', budgetUsd: 1, timeoutMinutes: 10 },
    ...overrides,
  };
  await upsertProject(pool, id, profile, new Date());
  return { dir, repo, dataDir, profile, cleanup: () => fs.rmSync(dir, { recursive: true, force: true }) };
}

export function devEnvelope(id: string, project = 'demo'): WorkItemEnvelope {
  return {
    id,
    type: 'dev',
    pool: 'dev',
    project_id: project,
    risk: 'R1',
    idempotency_key: `${project}:dev:${id}`,
    goal: 'Make slugify remove accents, collapse separators and trim hyphens so the test suite passes.',
    inputs: [{ kind: 'branch', ref: 'main' }],
    scope: { allow: ['src/**'], deny: ['test/**'] },
    requires: ['provider:anthropic', 'git'],
    deliverable: { kind: 'patch' },
    budget: { minutes_max: 10, on_exceed: 'abort' },
    checks: [{ command: 'node', args: ['--test'] }],
  };
}

export function context(pool: Pool, provider: Provider, dataDir: string): HandlerContext {
  return { db: pool, provider, workerId: 'test-worker', dataDir, model: 'opus', ttlSeconds: 120, heartbeatMs: 60_000, now: () => new Date(), log: () => undefined };
}

// The pilot project (WP-ADR-013): a disposable app and its QA suite, made into git repositories in
// the data directory from the templates in pilot/, and registered with their QA environment.
import fs from 'node:fs';
import path from 'node:path';
import { REPO_ROOT } from './config.ts';
import type { Queryable } from './db/pool.ts';
import { SYSTEM, type Actor } from './events.ts';
import { git, headSha } from './git.ts';
import { upsertProject, type ProjectProfile } from './projects.ts';
import { upsertResource } from './qa/resources.ts';

export const PILOT_PROJECT = 'demo-app';
export const PILOT_ENVIRONMENT = 'qa-demo-app';
export const PILOT_QA_PORT = 58080;

const PILOT_CONTEXT = [
  'Project demo-app: a small HTTP API in Node 24 with ES modules and no dependencies.',
  'Code lives in src/ (server.js routes requests; slugify.js holds the slug logic). Unit tests live in test/ and use node:test.',
  'Conventions: keep it dependency-free; JSON responses with a content-type header; errors as { "error": "..." } with a 4xx status;',
  'every new behavior gets unit tests in test/. Do not change /health/live, /health/ready or /version: the QA environment relies on them.',
].join(' ');

function initRepository(template: string, target: string): void {
  fs.cpSync(template, target, { recursive: true });
  git(target, 'init', '-q', '-b', 'main');
  git(target, 'add', '-A');
  git(target, 'commit', '-q', '-m', 'Initial version from the harness pilot template');
}

export interface PilotResult {
  created: boolean;
  appRepo: string;
  qaRepo: string;
  profile: ProjectProfile;
}

/** Idempotent: existing repositories are kept as they are and the registration is refreshed. */
export async function initPilot(db: Queryable, dataDir: string, now: Date, actor: Actor = SYSTEM): Promise<PilotResult> {
  const appRepo = path.join(dataDir, 'projects', 'demo-app');
  const qaRepo = path.join(dataDir, 'projects', 'demo-qa');
  const created = !fs.existsSync(appRepo);
  if (created) initRepository(path.join(REPO_ROOT, 'pilot', 'demo-app'), appRepo);
  if (!fs.existsSync(qaRepo)) initRepository(path.join(REPO_ROOT, 'pilot', 'demo-qa'), qaRepo);

  const profile: ProjectProfile = {
    repo: appRepo,
    defaultBranch: 'main',
    context: PILOT_CONTEXT,
    dev: { checks: [{ command: 'node', args: ['--test'] }], scopeAllow: ['src/**', 'test/**'], scopeDeny: [], risk: 'R1', effort: 'low', budgetUsd: 2, timeoutMinutes: 15 },
    review: { effort: 'low', budgetUsd: 1, timeoutMinutes: 10 },
    qa: {
      suite: { kind: 'node-test', repo: qaRepo, ref: headSha(qaRepo) },
      environment: { resourceId: PILOT_ENVIRONMENT, composeFile: 'compose.qa.yaml', port: PILOT_QA_PORT, readyPath: '/health/ready', versionPath: '/version', readyTimeoutSeconds: 120 },
    },
  };
  await upsertProject(db, PILOT_PROJECT, profile, now, actor);
  await upsertResource(db, { id: PILOT_ENVIRONMENT, projectId: PILOT_PROJECT, url: `http://127.0.0.1:${PILOT_QA_PORT}`, baselineSha: headSha(appRepo, 'main') }, now, actor);
  return { created, appRepo, qaRepo, profile };
}

// The pilot project (WP-ADR-013): a disposable app and its QA suite, made into git repositories in
// the data directory from the templates in pilot/, and registered with their QA environment. The
// suite is node:test, or k0lmena with the same cases (WP-ADR-029).
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { REPO_ROOT } from './config.ts';
import type { Queryable } from './db/pool.ts';
import { SYSTEM, type Actor } from './events.ts';
import { git, headSha } from './git.ts';
import { getProject, upsertProject, type ProjectProfile } from './projects.ts';
import type { SuiteProfile } from './qa/adapters.ts';
import { upsertResource } from './qa/resources.ts';
import { DEFAULT_K0LMENA_DIR } from './qa/suite-k0lmena.ts';

export const PILOT_PROJECT = 'demo-app';
export const PILOT_ENVIRONMENT = 'qa-demo-app';
// Below the Windows dynamic range (49152–65535), where winnat may reserve a port (WP-ADR-039).
export const PILOT_QA_PORT = 45080;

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

/**
 * A k0lmena suite repository: the engine files of `source` (a k0lmenIA repository) exactly as its
 * HEAD commit has them, plus the features and steps of `template` (a folder under pilot/). Read with
 * `git show`, so neither the working tree nor the index of the source repository is used or touched.
 */
export function initK0lmenaSuite(source: string, target: string, template = 'demo-qa-k0lmena', subject = 'demo-app'): void {
  const commit = headSha(source);
  const files = git(source, 'ls-tree', '-r', '--name-only', commit, '--', DEFAULT_K0LMENA_DIR).split(/\r?\n/).filter(Boolean);
  if (!files.includes(`${DEFAULT_K0LMENA_DIR}/package-lock.json`)) throw new Error(`${source} has no ${DEFAULT_K0LMENA_DIR}/package-lock.json at ${commit.slice(0, 12)}.`);
  for (const file of files) {
    const content = execFileSync('git', ['show', `${commit}:${file}`], { cwd: source, windowsHide: true, maxBuffer: 64 * 1024 * 1024 });
    fs.mkdirSync(path.dirname(path.join(target, file)), { recursive: true });
    fs.writeFileSync(path.join(target, file), content);
  }
  fs.cpSync(path.join(REPO_ROOT, 'pilot', template), target, { recursive: true });
  git(target, 'init', '-q', '-b', 'main');
  git(target, 'add', '-A');
  git(target, 'commit', '-q', '-m', `Suite of ${subject} on k0lmena from k0lmenIA ${commit}`);
}

export interface PilotResult {
  created: boolean;
  appRepo: string;
  qaRepo: string;
  profile: ProjectProfile;
}

export interface PilotOptions {
  /** Default node-test. k0lmena needs `k0lmenaSource` the first time, to create its suite repository. */
  suite?: 'node-test' | 'k0lmena';
  k0lmenaSource?: string;
  /** Default compose: the harness deploys. manual: a person does, with the steps below (WP-ADR-033). */
  deploy?: 'compose' | 'manual';
}

/**
 * The runbook of the pilot environment when a person deploys it: what the compose adapter does, done
 * by hand. A rehearsal of the manual flow for an environment the harness could deploy itself.
 */
export function manualPilotSteps(appRepo: string, dataDir: string): string[] {
  const scratch = path.join(dataDir, 'manual-deploy', '${COMMIT}');
  return [
    `Check out exactly that commit: \`git -C "${appRepo}" worktree add --detach "${scratch}" \${COMMIT}\``,
    `In that folder, from PowerShell: \`$env:APP_COMMIT='\${COMMIT}'; $env:QA_PORT='${PILOT_QA_PORT}'; docker compose -p ${PILOT_ENVIRONMENT} -f compose.qa.yaml up -d --build --wait\``,
    `Leave the folder and remove the checkout: \`git -C "${appRepo}" worktree remove --force "${scratch}"\``,
    'Open ${URL}/version and check that it reports that commit.',
  ];
}

/** Idempotent: existing repositories are kept as they are and the registration is refreshed. */
export async function initPilot(db: Queryable, dataDir: string, now: Date, actor: Actor = SYSTEM, options: PilotOptions = {}): Promise<PilotResult> {
  const appRepo = path.join(dataDir, 'projects', 'demo-app');
  const created = !fs.existsSync(appRepo);
  if (created) initRepository(path.join(REPO_ROOT, 'pilot', 'demo-app'), appRepo);

  let qaRepo: string;
  let suite: SuiteProfile;
  if (options.suite === 'k0lmena') {
    qaRepo = path.join(dataDir, 'projects', 'demo-qa-k0lmena');
    if (!fs.existsSync(qaRepo)) {
      if (!options.k0lmenaSource) throw new Error('The k0lmena suite of the pilot does not exist yet: give the k0lmenIA repository to copy the engine from.');
      initK0lmenaSuite(options.k0lmenaSource, qaRepo);
    }
    suite = { kind: 'k0lmena', repo: qaRepo, ref: headSha(qaRepo), profile: 'api' };
  } else {
    qaRepo = path.join(dataDir, 'projects', 'demo-qa');
    if (!fs.existsSync(qaRepo)) initRepository(path.join(REPO_ROOT, 'pilot', 'demo-qa'), qaRepo);
    suite = { kind: 'node-test', repo: qaRepo, ref: headSha(qaRepo) };
  }

  const previous = await getProject(db, PILOT_PROJECT);
  const profile: ProjectProfile = {
    repo: appRepo,
    defaultBranch: 'main',
    context: PILOT_CONTEXT,
    // Registering again refreshes what the harness derives; what a person declared stays.
    ...(previous?.profile.tracker ? { tracker: previous.profile.tracker } : {}),
    dev: { checks: [{ command: 'node', args: ['--test'] }], scopeAllow: ['src/**', 'test/**'], scopeDeny: [], risk: 'R1', effort: 'low', budgetUsd: 2, timeoutMinutes: 15 },
    review: { effort: 'low', budgetUsd: 1, timeoutMinutes: 10 },
    qa: {
      suite,
      environment: options.deploy === 'manual'
        ? { resourceId: PILOT_ENVIRONMENT, readyPath: '/health/ready', versionPath: '/version', readyTimeoutSeconds: 120, manual: { steps: manualPilotSteps(appRepo, dataDir) } }
        : { resourceId: PILOT_ENVIRONMENT, composeFile: 'compose.qa.yaml', port: PILOT_QA_PORT, readyPath: '/health/ready', versionPath: '/version', readyTimeoutSeconds: 120 },
    },
  };
  await upsertProject(db, PILOT_PROJECT, profile, now, actor);
  await upsertResource(db, { id: PILOT_ENVIRONMENT, projectId: PILOT_PROJECT, url: `http://127.0.0.1:${PILOT_QA_PORT}`, baselineSha: headSha(appRepo, 'main') }, now, actor);
  return { created, appRepo, qaRepo, profile };
}

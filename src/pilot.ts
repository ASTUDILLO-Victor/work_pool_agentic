// The pilot project (WP-ADR-013): a disposable app and its QA suite. It is a profile like any other
// (profiles/demo-app), registered through the same path as every project (WP-ADR-044). What stays
// here is what a profile cannot say: making, the first time, its repositories in the data directory
// from the templates in pilot/. The suite is node:test, or k0lmena with the same cases (WP-ADR-029).
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { REPO_ROOT } from './config.ts';
import type { Queryable } from './db/pool.ts';
import { SYSTEM, type Actor } from './events.ts';
import { git, headSha } from './git.ts';
import type { ProjectProfile } from './projects.ts';
import { DEFAULT_K0LMENA_DIR } from './qa/suite-k0lmena.ts';
import { registerProject } from './register.ts';

const PROFILE_DIR = path.join(REPO_ROOT, 'profiles', 'demo-app');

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
  /**
   * Default compose: the harness deploys. manual: a person does, with a runbook that does by hand
   * what the compose adapter does (WP-ADR-033), a rehearsal of the manual flow.
   */
  deploy?: 'compose' | 'manual';
}

/** Idempotent: existing repositories are kept as they are and the registration is refreshed. */
export async function initPilot(db: Queryable, dataDir: string, now: Date, actor: Actor = SYSTEM, options: PilotOptions = {}): Promise<PilotResult> {
  const appRepo = path.join(dataDir, 'projects', 'demo-app');
  const created = !fs.existsSync(appRepo);
  if (created) initRepository(path.join(REPO_ROOT, 'pilot', 'demo-app'), appRepo);

  const layers: string[] = [];
  let qaRepo: string;
  if (options.suite === 'k0lmena') {
    qaRepo = path.join(dataDir, 'projects', 'demo-qa-k0lmena');
    if (!fs.existsSync(qaRepo)) {
      if (!options.k0lmenaSource) throw new Error('The k0lmena suite of the pilot does not exist yet: give the k0lmenIA repository to copy the engine from.');
      initK0lmenaSuite(options.k0lmenaSource, qaRepo);
    }
    layers.push(path.join(PROFILE_DIR, 'suite-k0lmena.json'));
  } else {
    qaRepo = path.join(dataDir, 'projects', 'demo-qa');
    if (!fs.existsSync(qaRepo)) initRepository(path.join(REPO_ROOT, 'pilot', 'demo-qa'), qaRepo);
  }
  if (options.deploy === 'manual') layers.push(path.join(PROFILE_DIR, 'deploy-manual.json'));

  const registered = await registerProject(db, dataDir, path.join(PROFILE_DIR, 'profile.json'), now, undefined, actor, { layers });
  return { created, appRepo, qaRepo, profile: registered.profile };
}

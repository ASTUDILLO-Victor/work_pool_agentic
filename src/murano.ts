// Murano V3 inventario, the first real project (pilot 2). It is a profile like any other
// (profiles/mv3-inventario/profile.json), registered through the same path as every project
// (WP-ADR-044). What stays here is the one thing a profile cannot say: creating, the first time, the
// QA suite repositories the harness keeps for it, from the templates in pilot/.
import fs from 'node:fs';
import path from 'node:path';
import { REPO_ROOT } from './config.ts';
import type { Queryable } from './db/pool.ts';
import { SYSTEM, type Actor } from './events.ts';
import { git } from './git.ts';
import { initK0lmenaSuite } from './pilot.ts';
import { registerProject, type Registration } from './register.ts';

export const MV3_INVENTARIO = 'mv3-inventario';
const PROFILE_DIR = path.join(REPO_ROOT, 'profiles', MV3_INVENTARIO);

export interface MuranoOptions {
  /** Default node-test. k0lmena needs `k0lmenaSource` the first time, to create its suite repository. */
  suite?: 'node-test' | 'k0lmena';
  k0lmenaSource?: string;
  /** Ref of the source to mirror. Default: the remote-tracking ref of the base branch (the developer's copy). */
  upstreamRef?: string;
  /** Replace a base branch that has local commits (merges from before WP-ADR-032), tagging its old head first. */
  resetBase?: boolean;
}

/** Creates the suite repository of the chosen kind the first time; an existing one is kept as it is. */
function ensureSuiteRepository(dataDir: string, options: MuranoOptions): void {
  if (options.suite !== 'k0lmena') {
    const repo = path.join(dataDir, 'projects', `${MV3_INVENTARIO}-qa`);
    if (fs.existsSync(repo)) return;
    fs.cpSync(path.join(REPO_ROOT, 'pilot', 'mv3-inventario-qa'), repo, { recursive: true });
    git(repo, 'init', '-q', '-b', 'main');
    git(repo, 'add', '-A');
    git(repo, 'commit', '-q', '-m', 'Smoke suite of mv3-inventario from the harness template');
    return;
  }
  const repo = path.join(dataDir, 'projects', `${MV3_INVENTARIO}-qa-k0lmena`);
  if (fs.existsSync(repo)) return;
  if (!options.k0lmenaSource) throw new Error('The k0lmena suite of mv3-inventario does not exist yet: give the k0lmenIA repository to copy the engine from (--k0lmenia).');
  initK0lmenaSuite(options.k0lmenaSource, repo, 'mv3-inventario-qa-k0lmena', MV3_INVENTARIO);
}

/**
 * Registers (or refreshes) mv3-inventario from its profile: the harness clone mirrors the team's base
 * branch, read from `source`, which is only read. With the k0lmena suite, its scenarios tagged
 * @requiere-volcado stay out until the team's schema replaces the placeholder.
 */
export async function addMuranoInventario(
  db: Queryable,
  dataDir: string,
  source: string,
  now: Date,
  log: (message: string) => void,
  actor: Actor = SYSTEM,
  options: MuranoOptions = {},
): Promise<Registration> {
  if (!fs.existsSync(path.join(source, '.git'))) throw new Error(`${source} is not a git repository.`);
  ensureSuiteRepository(dataDir, options);
  return registerProject(db, dataDir, path.join(PROFILE_DIR, 'profile.json'), now, log, actor, {
    layers: options.suite === 'k0lmena' ? [path.join(PROFILE_DIR, 'suite-k0lmena.json')] : [],
    variables: { SOURCE: source, UPSTREAM_REF: options.upstreamRef ?? 'refs/remotes/origin/development' },
    resetBase: options.resetBase === true,
  });
}

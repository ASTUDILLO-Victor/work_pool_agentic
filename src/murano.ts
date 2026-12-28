// Pilot 2: Murano V3 inventario. The harness works on its OWN clone (WP-ADR-019), whose base branch
// mirrors the team's branch (WP-ADR-032): for now read from the remote-tracking ref of the
// developer's copy in Desktop\AmbienteErpIA, which is only read, never written. Nothing goes to
// GitLab from the harness: a person pushes. QA runs against the environment's own disposable MySQL
// and Redis, on a network without egress (WP-ADR-030, which replaced the smoke-only WP-ADR-020).
import fs from 'node:fs';
import path from 'node:path';
import { REPO_ROOT } from './config.ts';
import type { Queryable } from './db/pool.ts';
import { emit, SYSTEM, tx, type Actor } from './events.ts';
import { git, headSha } from './git.ts';
import { checkEnvironment, jestFailures, resolveCommand, runSetup } from './handlers/context.ts';
import { initK0lmenaSuite } from './pilot.ts';
import { runProcess } from './process.ts';
import { getProject, upsertProject, type ProjectProfile, type SetupCommand } from './projects.ts';
import type { SuiteProfile } from './qa/adapters.ts';
import { upsertResource } from './qa/resources.ts';
import type { Check } from './queue.ts';
import { NPMRC, npmrcSecretNames, npmrcTemplate } from './secrets.ts';
import { syncMirror, type MirrorSync, type Upstream } from './upstream.ts';

export const MV3_INVENTARIO = 'mv3-inventario';
const ENVIRONMENT = 'qa-mv3-inventario';
// Below the Windows dynamic range (49152–65535), where winnat may reserve a port after a reboot and
// Docker then silently fails to publish it, as happened to PostgreSQL's 55432 (WP-ADR-039).
export const MV3_QA_PORT = 45103;
const QA_PORT = MV3_QA_PORT;
const BASE_BRANCH = 'development';

// Curated from Murano's CONSTITUCION and the CLAUDE.md of the developer's copy (which is not
// versioned and points to tools the agent does not have). Workers load no CLAUDE.md themselves.
const CONTEXT = [
  'Project mv3-inventario: the "inventario" microservice of the Murano V3 ERP (products, warehouses, stock movements, purchase orders, requisitions).',
  'Stack: TypeScript (strict: false), Express, TypeORM over MySQL, multi-tenant; Node 22 in production.',
  'Architecture: every module in src/modules follows routes.ts -> controller.ts -> component.ts -> repository.ts. Business errors use the statusCode/cause shape.',
  'Domain names, user messages and code comments are written in Spanish.',
  'Multi-tenancy: every query filters by codEmpresa; never remove or bypass a tenant filter. Connections: cnxConsulta (read-only) and cnxProceso (read-write).',
  'Tests: Jest, *.spec.ts next to the code. Unit tests use the mocked connections in src/__test-helpers__ (cnxMock.ts, reqMock.ts, usuarioSistemaMock.ts) and never a real database.',
  'Team rules (Murano CONSTITUCION): never touch src/middlewares, src/globals or src/connections (the harness blocks it); never edit, skip or weaken a failing test to make it pass;',
  'no new dependencies; keep the change under 400 lines; never put real personal or payment data in code, tests or logs (Ecuador LOPDP, PCI-DSS).',
].join('\n');

/**
 * npm ci with the npm configuration of this machine (WP-ADR-043). The npmrc only references its
 * secrets as ${NAME}; their values reach npm through its environment.
 */
function setupFor(npmrc: string): SetupCommand[] {
  return [
    {
      command: 'npm',
      args: ['ci', '--userconfig', '${HARNESS_DATA_DIR}/npm/npmrc', '--no-audit', '--no-fund', '--prefer-offline'],
      secrets: npmrcSecretNames(npmrc),
      timeoutMinutes: 15,
    },
  ];
}

const TYPECHECK: Check = { command: 'node', args: ['node_modules/typescript/bin/tsc', '--noEmit'] };
const JEST: Check = { command: 'node', args: ['node_modules/jest/bin/jest.js', '--no-coverage'], kind: 'jest-baseline', acceptsPaths: true };
const FORBIDDEN_ZONES = ['src/middlewares/**', 'src/globals/**', 'src/connections/**'];

// Harness files copied into the build checkout of the QA environment. .harness-db is the build
// context of its MySQL image: the init scripts run in name order (schema, users, seed).
const QA_OVERLAY: Record<string, string> = {
  'compose.qa.yaml': 'profiles/mv3-inventario/compose.qa.yaml',
  '.harness.Dockerfile': 'profiles/mv3-inventario/Dockerfile',
  '.harness-db/Dockerfile': 'profiles/mv3-inventario/db/Dockerfile',
  '.harness-db/01-schema.sql': 'profiles/mv3-inventario/db/01-schema.sql',
  '.harness-db/02-users.sql': 'profiles/mv3-inventario/db/02-users.sql',
  '.harness-db/03-seed.sql': 'profiles/mv3-inventario/db/03-seed.sql',
};

/** Writes the npmrc template the setup command uses and returns it. It holds references, never a credential. */
function ensureNpmrc(dataDir: string): string {
  const template = npmrcTemplate();
  const file = path.join(dataDir, 'npm', 'npmrc');
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, template);
  return template;
}

/** Failing tests on the base branch: the Jest check only fails a change on NEW failures. */
export async function jestBaseline(cwd: string, reportDir: string): Promise<string[]> {
  const report = path.join(reportDir, `jest-baseline-${Date.now()}.json`);
  const { file, args } = resolveCommand(JEST.command, [...JEST.args, '--json', `--outputFile=${report}`]);
  const result = await runProcess(file, args, { cwd, timeoutMs: 20 * 60_000, env: checkEnvironment() });
  if (!fs.existsSync(report)) throw new Error(`Jest produced no report on the base branch (exit ${result.exitCode}).`);
  const failures = jestFailures(JSON.parse(fs.readFileSync(report, 'utf8')), cwd);
  fs.rmSync(report, { force: true });
  return failures;
}

function initSuiteRepository(target: string): void {
  if (fs.existsSync(target)) return;
  fs.cpSync(path.join(REPO_ROOT, 'pilot', 'mv3-inventario-qa'), target, { recursive: true });
  git(target, 'init', '-q', '-b', 'main');
  git(target, 'add', '-A');
  git(target, 'commit', '-q', '-m', 'Smoke suite of mv3-inventario from the harness template');
}

export interface MuranoOptions {
  /** Default node-test. k0lmena needs `k0lmenaSource` the first time, to create its suite repository. */
  suite?: 'node-test' | 'k0lmena';
  k0lmenaSource?: string;
  /** Ref of the source to mirror. Default: the remote-tracking ref of the base branch (the developer's copy). */
  upstreamRef?: string;
  /** Replace a base branch that has local commits (merges from before WP-ADR-032), tagging its old head first. */
  resetBase?: boolean;
}

/** The QA suite of the profile, creating its repository the first time. */
function inventarioSuite(dataDir: string, options: MuranoOptions): SuiteProfile {
  if (options.suite !== 'k0lmena') {
    const repo = path.join(dataDir, 'projects', `${MV3_INVENTARIO}-qa`);
    initSuiteRepository(repo);
    return { kind: 'node-test', repo, ref: headSha(repo) };
  }
  const repo = path.join(dataDir, 'projects', `${MV3_INVENTARIO}-qa-k0lmena`);
  if (!fs.existsSync(repo)) {
    if (!options.k0lmenaSource) throw new Error('The k0lmena suite of mv3-inventario does not exist yet: give the k0lmenIA repository to copy the engine from (--k0lmenia).');
    initK0lmenaSuite(options.k0lmenaSource, repo, 'mv3-inventario-qa-k0lmena', MV3_INVENTARIO);
  }
  // Scenarios tagged @requiere-volcado need the team's schema; they stay out until the dump replaces the placeholder.
  return { kind: 'k0lmena', repo, ref: headSha(repo), profile: 'api', tags: 'not @requiere-volcado' };
}

export interface MuranoResult {
  clone: string;
  baseSha: string;
  baselineFailures: string[];
  profile: ProjectProfile;
  sync: MirrorSync;
}

/**
 * Registers (or refreshes) mv3-inventario: creates the harness clone if needed, mirrors the team's
 * base branch into it, installs dependencies, records the failing tests of the base branch and
 * registers the project and its QA environment. Only reads the source repository.
 */
export async function addMuranoInventario(
  db: Queryable,
  dataDir: string,
  source: string,
  now: Date,
  log: (message: string) => void,
  actor: Actor = SYSTEM,
  options: MuranoOptions = {},
): Promise<MuranoResult> {
  if (!fs.existsSync(path.join(source, '.git'))) throw new Error(`${source} is not a git repository.`);
  const clone = path.join(dataDir, 'projects', MV3_INVENTARIO);
  if (!fs.existsSync(clone)) {
    // An empty repository: it holds only the mirrored branch, not the developer's other branches.
    log(`Creating the harness clone ${clone}`);
    fs.mkdirSync(clone, { recursive: true });
    git(clone, 'init', '-q', '-b', BASE_BRANCH);
  }
  const upstream: Upstream = { source, ref: options.upstreamRef ?? `refs/remotes/origin/${BASE_BRANCH}` };
  log(`Mirroring ${BASE_BRANCH} from ${upstream.ref} of ${source}`);
  const resetTag = options.resetBase ? `harness/pre-mirror-${now.toISOString().slice(0, 10)}` : undefined;
  const sync = syncMirror(clone, upstream, BASE_BRANCH, resetTag ? { resetTag } : {});
  log(
    sync.outcome === 'unchanged'
      ? `${BASE_BRANCH} already at ${sync.to.slice(0, 12)} (upstream commit of ${sync.upstreamDate})`
      : `${BASE_BRANCH} ${sync.outcome} ${sync.from?.slice(0, 12) ?? '(new)'} -> ${sync.to.slice(0, 12)} (upstream commit of ${sync.upstreamDate})${sync.keptAs ? `; the old head is kept as tag ${sync.keptAs}` : ''}`,
  );
  if (sync.outcome !== 'unchanged') {
    await tx(db, async (client) => {
      emit(client, { type: 'project.base_synced', actor, occurredAt: now, projectId: MV3_INVENTARIO, payload: { branch: BASE_BRANCH, upstream: { ...upstream }, ...sync } });
    });
  }
  const setup = setupFor(ensureNpmrc(dataDir));
  log('Installing dependencies (npm ci)');
  await runSetup(setup, clone, dataDir);
  log('Recording the failing tests of the base branch (Jest, about a minute)');
  const baselineFailures = await jestBaseline(clone, path.join(dataDir, 'npm'));
  const baselineFiles = [...new Set(baselineFailures.map((failure) => failure.split(' > ')[0]!))];

  const suite = inventarioSuite(dataDir, options);
  const baseSha = headSha(clone, BASE_BRANCH);
  const previous = await getProject(db, MV3_INVENTARIO);

  const profile: ProjectProfile = {
    repo: clone,
    defaultBranch: BASE_BRANCH,
    upstream,
    context: CONTEXT,
    setup,
    // Registering again refreshes what the harness derives; what a person declared stays.
    ...(previous?.profile.tracker ? { tracker: previous.profile.tracker } : {}),
    dev: {
      checks: [TYPECHECK, { ...JEST, baseline: baselineFailures }],
      scopeAllow: ['src/**'],
      // Failing tests are not to be edited (CONSTITUCION): their files are closed to writes.
      scopeDeny: [...FORBIDDEN_ZONES, ...baselineFiles],
      risk: 'R1',
      effort: 'low',
      budgetUsd: 3,
      timeoutMinutes: 30,
      maxDiffLines: 400,
      testFiles: ['**/*.spec.ts'],
    },
    review: { effort: 'low', budgetUsd: 1.5, timeoutMinutes: 20 },
    qa: {
      suite,
      environment: {
        resourceId: ENVIRONMENT,
        composeFile: 'compose.qa.yaml',
        port: QA_PORT,
        readyPath: '/openapi.json',
        versionPath: '',
        readyTimeoutSeconds: 300,
        verification: 'image-label',
        service: 'app',
        overlay: QA_OVERLAY,
        // The npm configuration with its credentials, resolved in memory and mounted only while the image installs.
        buildSecrets: [NPMRC],
        deployTimeoutMinutes: 30,
        recreate: true,
      },
      // No version endpoint in this service: the image label is the strongest proof available, enough up to R2.
      minimumLevel: { R0: 'ARTIFACT_VERIFIED', R1: 'ARTIFACT_VERIFIED', R2: 'ARTIFACT_VERIFIED', R3: 'MACHINE_VERIFIED' },
    },
  };
  await upsertProject(db, MV3_INVENTARIO, profile, now, actor);
  await upsertResource(db, { id: ENVIRONMENT, projectId: MV3_INVENTARIO, url: `http://127.0.0.1:${QA_PORT}`, baselineSha: baseSha }, now, actor);
  return { clone, baseSha, baselineFailures, profile, sync };
}

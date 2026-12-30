// Registering a project from its profile file (WP-ADR-044): the one path every project takes, the
// pilot and Murano included. It prepares the repository (a local one, or a clone of the harness whose
// base branch mirrors a team's branch), installs what the profile says, records the tests that
// already fail on the base branch, pins the QA suite and registers the project with its QA environment.
import fs from 'node:fs';
import path from 'node:path';
import { verdictTemplateProblems } from './codehost.ts';
import { REPO_ROOT } from './config.ts';
import type { Queryable } from './db/pool.ts';
import { emit, SYSTEM, tx, type Actor } from './events.ts';
import { branchExists, git, headSha } from './git.ts';
import { checkEnvironment, jestFailures, resolveCommand, runSetup } from './handlers/context.ts';
import { entryTemplateProblems } from './knowledge/draft.ts';
import { runProcess } from './process.ts';
import { baselineChecks, contextText, loadProfileFile, ProfileError, type ProfileFile } from './profile-file.ts';
import { getProject, upsertProject, type ProjectProfile, type SetupCommand } from './projects.ts';
import { upsertResource } from './qa/resources.ts';
import type { Check } from './queue.ts';
import { npmrcSecretNames, npmrcTemplate } from './secrets.ts';
import { ticketTemplateProblems } from './tracker/draft.ts';
import { defaultUpstreamRef, syncMirror, type MirrorSync, type Upstream } from './upstream.ts';

const insideHarness = (file: string): boolean => {
  const relative = path.relative(REPO_ROOT, file);
  return relative !== '' && !relative.startsWith('..') && !path.isAbsolute(relative);
};

/** The npm configuration of this machine, as setup commands and builds read it. It holds references, never a credential. */
export function ensureNpmrc(dataDir: string): string {
  const template = npmrcTemplate();
  const file = path.join(dataDir, 'npm', 'npmrc');
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, template);
  return template;
}

/** Failing tests of a Jest check on the base branch: the check then fails a change only on new failures. */
export async function jestBaseline(check: Check, cwd: string, reportDir: string): Promise<string[]> {
  fs.mkdirSync(reportDir, { recursive: true });
  const report = path.join(reportDir, `jest-baseline-${Date.now()}.json`);
  const { file, args } = resolveCommand(check.command, [...check.args, '--json', `--outputFile=${report}`]);
  const result = await runProcess(file, args, { cwd, timeoutMs: 20 * 60_000, env: checkEnvironment() });
  if (!fs.existsSync(report)) throw new Error(`Jest produced no report on the base branch (exit ${result.exitCode}).`);
  const failures = jestFailures(JSON.parse(fs.readFileSync(report, 'utf8')), cwd);
  fs.rmSync(report, { force: true });
  return failures;
}

export interface RegisterOptions {
  /** Further profile files layered on the first one: each replaces only the keys it names. */
  layers?: string[];
  /** Values for the ${NAME} placeholders of the profile. */
  variables?: Record<string, string>;
  /** Replace a mirrored base branch that has local commits, tagging its old head first. */
  resetBase?: boolean;
  /** How the failing tests of a baseline check are recorded; tests replace it. */
  recordBaseline?: (check: Check, repo: string, reportDir: string) => Promise<string[]>;
}

export interface Registration {
  id: string;
  repo: string;
  baseSha: string;
  /** Failing tests on the base branch, of every baseline check together. */
  baselineFailures: string[];
  profile: ProjectProfile;
  /** How the mirrored base branch moved; null for a local repository. */
  sync: MirrorSync | null;
  files: string[];
}

function prepareRepository(file: ProfileFile, dataDir: string, now: Date, log: (message: string) => void, resetBase: boolean): { repo: string; upstream: Upstream | null; sync: MirrorSync | null } {
  const { repository } = file;
  if (repository.path) {
    if (!fs.existsSync(path.join(repository.path, '.git'))) throw new Error(`${repository.path} is not a git repository.`);
    if (!branchExists(repository.path, repository.branch)) throw new Error(`${repository.path} has no branch ${repository.branch}.`);
    return { repo: repository.path, upstream: null, sync: null };
  }
  const source = repository.source!;
  const repo = path.join(dataDir, 'projects', file.id);
  if (!fs.existsSync(repo)) {
    // An empty repository: it holds only the mirrored branch, not the other branches of the source.
    log(`Creating the harness clone ${repo}`);
    fs.mkdirSync(repo, { recursive: true });
    git(repo, 'init', '-q', '-b', repository.branch);
  }
  const upstream: Upstream = { source, ref: repository.ref ?? defaultUpstreamRef(source, repository.branch), ...(repository.auth ? { auth: repository.auth } : {}) };
  log(`Mirroring ${repository.branch} from ${upstream.ref} of ${source}`);
  const resetTag = resetBase ? `harness/pre-mirror-${now.toISOString().slice(0, 10)}` : undefined;
  const sync = syncMirror(repo, upstream, repository.branch, resetTag ? { resetTag } : {});
  log(
    sync.outcome === 'unchanged'
      ? `${repository.branch} already at ${sync.to.slice(0, 12)} (upstream commit of ${sync.upstreamDate})`
      : `${repository.branch} ${sync.outcome} ${sync.from?.slice(0, 12) ?? '(new)'} -> ${sync.to.slice(0, 12)} (upstream commit of ${sync.upstreamDate})${sync.keptAs ? `; the old head is kept as tag ${sync.keptAs}` : ''}`,
  );
  return { repo, upstream, sync };
}

/**
 * Registers, or refreshes, the project a profile file describes. Registering again refreshes what the
 * harness derives (the mirrored base, the baseline, the pinned suite); a tracker a person declared
 * with `project tracker` stays unless the file declares one itself.
 */
export async function registerProject(db: Queryable, dataDir: string, file: string, now: Date, log: (message: string) => void = () => undefined, actor: Actor = SYSTEM, options: RegisterOptions = {}): Promise<Registration> {
  const loaded = loadProfileFile(file, { dataDir, ...(options.layers ? { layers: options.layers } : {}), ...(options.variables ? { variables: options.variables } : {}) });
  const described = loaded.profile;
  const { repo, upstream, sync } = prepareRepository(described, dataDir, now, log, options.resetBase === true);
  const branch = described.repository.branch;
  if (sync && sync.outcome !== 'unchanged') {
    await tx(db, async (client) => {
      emit(client, { type: 'project.base_synced', actor, occurredAt: now, projectId: described.id, payload: { branch, upstream: { ...upstream! }, ...sync } });
    });
  }

  const npmrc = ensureNpmrc(dataDir);
  const setup: SetupCommand[] = (described.setup ?? []).map((step) => {
    const { secrets, ...command } = step;
    return { ...command, ...(secrets === undefined ? {} : { secrets: secrets === 'npmrc' ? npmrcSecretNames(npmrc) : secrets }) };
  });
  if (setup.length > 0) {
    log(`Installing: ${setup.map((step) => [step.command, ...step.args.slice(0, 1)].join(' ')).join('; ')}`);
    await runSetup(setup, repo, dataDir);
  }

  const record = options.recordBaseline ?? jestBaseline;
  const baselineFailures: string[] = [];
  const checks: Check[] = [];
  for (const check of described.dev.checks) {
    if (!baselineChecks([check]).length) {
      checks.push(check);
      continue;
    }
    log('Recording the tests that already fail on the base branch');
    const failures = await record(check, repo, path.join(dataDir, 'npm'));
    baselineFailures.push(...failures);
    checks.push({ ...check, baseline: failures });
  }
  // Failing tests are not to be edited to make them pass: their files are closed to writes.
  const baselineFiles = [...new Set(baselineFailures.map((failure) => failure.split(' > ')[0]!))];

  const baseSha = headSha(repo, branch);
  const previous = await getProject(db, described.id);
  const tracker = described.tracker ?? previous?.profile.tracker;

  let qa: ProjectProfile['qa'];
  let resource: { id: string; url: string } | null = null;
  if (described.qa) {
    const { suite, environment, ...rest } = described.qa;
    if (!fs.existsSync(path.join(suite.repo, '.git'))) throw new ProfileError(loaded.files.join(' + '), [`qa.suite.repo is not a git repository: ${suite.repo}`]);
    const ref = headSha(suite.repo, suite.ref);
    const { url, ...deployed } = environment;
    // A build file of the harness itself is recorded relative to it, so the registration survives a move of the installation.
    const overlay = deployed.overlay && Object.fromEntries(Object.entries(deployed.overlay).map(([target, source]) => [target, insideHarness(source) ? path.relative(REPO_ROOT, source).replace(/\\/g, '/') : source]));
    for (const source of Object.values(environment.overlay ?? {})) {
      if (!fs.existsSync(source)) throw new ProfileError(loaded.files.join(' + '), [`qa.environment.overlay names a file that does not exist: ${source}`]);
    }
    qa = { ...rest, suite: { ...suite, ref }, environment: { ...deployed, ...(overlay ? { overlay } : {}) } };
    resource = { id: environment.resourceId, url: url ?? `http://127.0.0.1:${environment.port}` };
  }

  let tickets: ProjectProfile['tickets'];
  if (described.tickets) {
    const { template } = described.tickets;
    if (!fs.existsSync(template)) throw new ProfileError(loaded.files.join(' + '), [`tickets.template does not exist: ${template}`]);
    const wrong = ticketTemplateProblems(fs.readFileSync(template, 'utf8'));
    if (wrong.length > 0) throw new ProfileError(loaded.files.join(' + '), wrong.map((problem) => `tickets.template (${template}): ${problem}`));
    tickets = { ...described.tickets, template: insideHarness(template) ? path.relative(REPO_ROOT, template).replace(/\\/g, '/') : template };
  }

  let knowledge: ProjectProfile['knowledge'];
  if (described.knowledge) {
    const declared = described.knowledge;
    const wrong: string[] = [];
    if (declared.kind === 'files' && !(fs.existsSync(declared.dir) && fs.statSync(declared.dir).isDirectory())) wrong.push(`knowledge.dir is not a folder: ${declared.dir}`);
    const template = declared.kind === 'files' ? declared.template : declared.record?.template;
    if (template !== undefined) {
      if (!fs.existsSync(template)) wrong.push(`the template of knowledge base entries does not exist: ${template}`);
      else wrong.push(...entryTemplateProblems(fs.readFileSync(template, 'utf8')).map((problem) => `the template of knowledge base entries (${template}): ${problem}`));
    }
    if (wrong.length > 0) throw new ProfileError(loaded.files.join(' + '), wrong);
    // A template of the harness itself is recorded relative to it, so the registration survives a move of the installation.
    const kept = template !== undefined && insideHarness(template) ? path.relative(REPO_ROOT, template).replace(/\\/g, '/') : template;
    knowledge = declared.kind === 'files'
      ? { ...declared, ...(kept !== undefined ? { template: kept } : {}) }
      : { ...declared, ...(declared.record ? { record: { ...declared.record, ...(kept !== undefined ? { template: kept } : {}) } } : {}) };
  }

  let codeHost: ProjectProfile['codeHost'];
  if (described.codeHost) {
    const template = described.codeHost.feedbackTemplate;
    if (template !== undefined) {
      if (!fs.existsSync(template)) throw new ProfileError(loaded.files.join(' + '), [`codeHost.feedbackTemplate does not exist: ${template}`]);
      const wrong = verdictTemplateProblems(fs.readFileSync(template, 'utf8'));
      if (wrong.length > 0) throw new ProfileError(loaded.files.join(' + '), wrong.map((problem) => `codeHost.feedbackTemplate (${template}): ${problem}`));
    }
    codeHost = { ...described.codeHost, ...(template !== undefined ? { feedbackTemplate: insideHarness(template) ? path.relative(REPO_ROOT, template).replace(/\\/g, '/') : template } : {}) };
  }

  const profile: ProjectProfile = {
    repo,
    defaultBranch: branch,
    ...(upstream ? { upstream } : {}),
    context: contextText(described.context),
    ...(described.contextFiles ? { contextFiles: described.contextFiles } : {}),
    ...(setup.length > 0 ? { setup } : {}),
    dev: { ...described.dev, checks, scopeDeny: [...new Set([...described.dev.scopeDeny, ...baselineFiles])] },
    review: described.review,
    ...(described.spec ? { spec: described.spec } : {}),
    ...(qa ? { qa } : {}),
    ...(tracker ? { tracker } : {}),
    ...(tickets ? { tickets } : {}),
    ...(described.queue ? { queue: described.queue } : {}),
    ...(knowledge ? { knowledge } : {}),
    ...(codeHost ? { codeHost } : {}),
    ...(described.retention ? { retention: described.retention } : {}),
  };
  await upsertProject(db, described.id, profile, now, actor);
  if (resource) await upsertResource(db, { id: resource.id, projectId: described.id, url: resource.url, baselineSha: baseSha }, now, actor);
  return { id: described.id, repo, baseSha, baselineFailures, profile, sync, files: loaded.files };
}

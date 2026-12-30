// A project described in a file (WP-ADR-044; QA.txt section 10): everything the harness needs to
// work on a repository, so that no project needs code of its own. The file is JSON, read with what
// Node ships. Further files can be layered on top of it (a machine's own tracker or suite, kept
// outside the repository), each one replacing only the keys it names.
//
// In any text, ${NAME} is replaced by a value given at registration, by ${HARNESS_DATA_DIR} or by
// ${PROFILE_DIR}, the folder of the file that holds the text. A relative path means relative to that folder.
import fs from 'node:fs';
import path from 'node:path';
import { codeHostProfileProblems, type CodeHostProfile } from './codehost/types.ts';
import { knowledgeProfileProblems } from './knowledge/draft.ts';
import type { KnowledgeProfile } from './knowledge/types.ts';
import type { AgentSettings, ProjectProfile, QaProfile, SetupCommand, TicketSettings } from './projects.ts';
import { BROWSER_CHANNELS, evidenceProblems, MAX_SUITE_MINUTES, smokeProblems, SUITE_BROWSERS, type Environment, type SuiteProfile } from './qa/adapters.ts';
import { testDataProblems } from './qa/test-data.ts';
import { RISKS, type Check } from './queue.ts';
import { queueSettingsProblems, type QueueSettings } from './queue-classes.ts';
import { retentionProblems, type RetentionSettings } from './retention.ts';
import { trackerProfileProblems, type TrackerProfile } from './tracker/types.ts';
import type { ReadAccess } from './upstream.ts';

export class ProfileError extends Error {
  override name = 'ProfileError';
  readonly problems: string[];
  constructor(file: string, problems: string[]) {
    super(`The project profile ${file} cannot be used:\n${problems.map((problem) => `- ${problem}`).join('\n')}`);
    this.problems = problems;
  }
}

/** A setup command as the file writes it: "npmrc" asks for the secrets the npm configuration of this machine references. */
export type FileSetupCommand = Omit<SetupCommand, 'secrets'> & { secrets?: string[] | 'npmrc' };

export interface FileRepository {
  /** An existing local repository the harness works in. */
  path?: string;
  /** Or a repository to mirror into a clone the harness owns (WP-ADR-019 and 032): the base branch then mirrors `ref` of it. */
  source?: string;
  /** Ref read from the source. Default: the branch itself on a server, refs/remotes/origin/<branch> in a local copy. */
  ref?: string;
  /** The base branch. */
  branch: string;
  /** A read token for a source that asks who is reading (WP-ADR-052): the name of its secret and, for a deploy token, its user name. */
  auth?: ReadAccess;
}

export interface FileEnvironment extends Omit<Environment, 'url'> {
  /** Where the environment answers. Required when a person deploys it; a Compose environment answers on its port of this machine. */
  url?: string;
}

/** The suite as the file writes it: `ref` may be HEAD, pinned to the commit the suite has at registration. */
export type FileSuite = SuiteProfile;

export interface ProfileFile {
  id: string;
  repository: FileRepository;
  /** Stack, conventions and rules for the agents: one text, or its lines. */
  context: string | string[];
  contextFiles?: string[];
  setup?: FileSetupCommand[];
  dev: ProjectProfile['dev'];
  review: AgentSettings;
  spec?: AgentSettings;
  qa?: Omit<QaProfile, 'suite' | 'environment'> & { suite: FileSuite; environment: FileEnvironment };
  tracker?: TrackerProfile;
  /** How the project writes its tickets: `template` is a file next to the profile (WP-ADR-046). */
  tickets?: TicketSettings;
  /** Queue classes and how many items may be in hand at once (WP-ADR-049). */
  queue?: QueueSettings;
  /** The knowledge base of the project (WP-ADR-050): its folders and templates are files next to the profile. */
  knowledge?: KnowledgeProfile;
  /** Where the team keeps its merge requests and pipelines (WP-ADR-052). */
  codeHost?: CodeHostProfile;
  /** How long evidence and logs are kept on disk: { evidenceDays?, logsDays? }, in days or "forever" (WP-ADR-058). */
  retention?: RetentionSettings;
}

/** Placeholders a later step fills in for each request or run: registration leaves them as they are. */
const RUNTIME_PLACEHOLDERS = new Set(['COMMIT', 'BRANCH', 'REPO', 'URL', 'NAMESPACE', 'ITEM']);
const PLACEHOLDER = /\$\{([A-Za-z_][A-Za-z0-9_]*)\}/g;
const PROJECT_ID = /^[a-z0-9][a-z0-9._-]{1,62}$/;

const isObject = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value);
const isText = (value: unknown): value is string => typeof value === 'string' && value.trim() !== '';
const isTextList = (value: unknown): value is string[] => Array.isArray(value) && value.every((entry) => typeof entry === 'string');
const isPositive = (value: unknown): value is number => typeof value === 'number' && Number.isFinite(value) && value > 0;

/**
 * Objects merge key by key; anything else, lists included, is replaced by the layer on top; a key the
 * layer sets to null is removed (the rules of a JSON merge patch).
 */
export function mergeProfiles(base: unknown, layer: unknown): unknown {
  if (!isObject(layer)) return layer;
  const merged: Record<string, unknown> = isObject(base) ? { ...base } : {};
  for (const [key, value] of Object.entries(layer)) {
    if (value === null) delete merged[key];
    else merged[key] = mergeProfiles(merged[key], value);
  }
  return merged;
}

function substitute(value: unknown, variables: Record<string, string>, missing: Set<string>, keep: Set<string>): unknown {
  if (typeof value === 'string') {
    return value.replace(PLACEHOLDER, (whole, name: string) => {
      if (RUNTIME_PLACEHOLDERS.has(name) || keep.has(name)) return whole;
      const found = variables[name];
      if (found === undefined) {
        missing.add(name);
        return whole;
      }
      return found;
    });
  }
  if (Array.isArray(value)) return value.map((entry) => substitute(entry, variables, missing, keep));
  if (isObject(value)) return Object.fromEntries(Object.entries(value).map(([key, entry]) => [key, substitute(entry, variables, missing, key === 'setup' ? new Set([...keep, 'HARNESS_DATA_DIR']) : keep)]));
  return value;
}

function readJson(file: string): unknown {
  if (!fs.existsSync(file)) throw new ProfileError(file, ['the file does not exist']);
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8').replace(/^﻿/, ''));
  } catch (error) {
    throw new ProfileError(file, [`it is not valid JSON: ${(error as Error).message}`]);
  }
}

const settingsProblems = (name: string, value: unknown): string[] => {
  if (!isObject(value)) return [`${name} is required: { effort, budgetUsd, timeoutMinutes }`];
  return [
    ...(['low', 'medium', 'high', 'xhigh', 'max'].includes(value.effort as string) ? [] : [`${name}.effort is low, medium, high, xhigh or max`]),
    ...(isPositive(value.budgetUsd) ? [] : [`${name}.budgetUsd is a positive number`]),
    ...(isPositive(value.timeoutMinutes) ? [] : [`${name}.timeoutMinutes is a positive number`]),
  ];
};

const commandProblems = (name: string, value: unknown): string[] => (isObject(value) && isText(value.command) && isTextList(value.args) ? [] : [`${name} needs a command and a list of args`]);

/** Everything wrong with a profile, in words a person can act on. Empty when it can be registered. */
export function profileProblems(raw: unknown): string[] {
  if (!isObject(raw)) return ['it must be a JSON object'];
  const problems: string[] = [];
  if (!isText(raw.id) || !PROJECT_ID.test(raw.id)) problems.push('id is required: lowercase letters, digits, dots, dashes or underscores (2 to 63 characters)');

  const repository = raw.repository;
  if (!isObject(repository)) problems.push('repository is required: { path | source, branch }');
  else {
    if (isText(repository.path) === isText(repository.source)) problems.push('repository needs exactly one of path (a local repository to work in) or source (a repository to mirror into a clone of the harness)');
    if (!isText(repository.branch)) problems.push('repository.branch is required: the base branch');
    if (repository.ref !== undefined && !isText(repository.source)) problems.push('repository.ref only applies with repository.source');
    if (repository.auth !== undefined) {
      const auth = repository.auth;
      if (!isObject(auth) || typeof auth.secret !== 'string' || !/^[A-Z][A-Z0-9_]*$/.test(auth.secret) || (auth.user !== undefined && !isText(auth.user))) problems.push('repository.auth is { secret, user? }: the name of the secret with a read token and, for a deploy token, its user name');
      if (!isText(repository.source) || !/^https:\/\/|^http:\/\/(127\.0\.0\.1|localhost|\[::1\])([:/]|$)/i.test(repository.source)) problems.push('repository.auth only applies to a repository.source read over https');
    }
  }

  if (!isText(raw.context) && !(isTextList(raw.context) && raw.context.length > 0)) problems.push('context is required: what an agent must know about the project, as a text or a list of lines');
  if (raw.contextFiles !== undefined && !isTextList(raw.contextFiles)) problems.push('contextFiles is a list of repository files');

  if (raw.setup !== undefined) {
    if (!Array.isArray(raw.setup)) problems.push('setup is a list of commands');
    else {
      raw.setup.forEach((step, index) => {
        problems.push(...commandProblems(`setup[${index}]`, step));
        if (isObject(step) && step.secrets !== undefined && step.secrets !== 'npmrc' && !isTextList(step.secrets)) problems.push(`setup[${index}].secrets is a list of secret names, or "npmrc"`);
      });
    }
  }

  const dev = raw.dev;
  if (!isObject(dev)) problems.push('dev is required: { checks, scopeAllow, scopeDeny, risk, effort, budgetUsd, timeoutMinutes }');
  else {
    problems.push(...settingsProblems('dev', dev));
    if (!Array.isArray(dev.checks) || dev.checks.length === 0) problems.push('dev.checks needs at least one command the harness can run to verify a change (WP-ADR-016)');
    else {
      dev.checks.forEach((check, index) => {
        problems.push(...commandProblems(`dev.checks[${index}]`, check));
        if (isObject(check) && check.kind !== undefined && check.kind !== 'exit-code' && check.kind !== 'jest-baseline') problems.push(`dev.checks[${index}].kind is exit-code or jest-baseline`);
      });
    }
    if (!isTextList(dev.scopeAllow) || dev.scopeAllow.length === 0) problems.push('dev.scopeAllow needs at least one path an agent may change');
    if (!isTextList(dev.scopeDeny)) problems.push('dev.scopeDeny is a list of paths, possibly empty');
    if (!RISKS.includes(dev.risk as (typeof RISKS)[number])) problems.push(`dev.risk is one of ${RISKS.join(', ')}`);
    if (dev.maxDiffLines !== undefined && !isPositive(dev.maxDiffLines)) problems.push('dev.maxDiffLines is a positive number');
    if (dev.testFiles !== undefined && !isTextList(dev.testFiles)) problems.push('dev.testFiles is a list of globs');
  }
  problems.push(...settingsProblems('review', raw.review));
  if (raw.spec !== undefined) problems.push(...settingsProblems('spec', raw.spec));

  if (raw.qa !== undefined) {
    if (!isObject(raw.qa)) problems.push('qa is an object: { suite, environment }');
    else {
      const suite = raw.qa.suite;
      if (!isObject(suite) || !isText(suite.repo) || !isText(suite.ref)) problems.push('qa.suite is required: { kind, repo, ref }');
      else if (suite.kind !== 'node-test' && suite.kind !== 'k0lmena') problems.push('qa.suite.kind is node-test or k0lmena');
      else if (suite.kind === 'k0lmena' && !isText(suite.profile)) problems.push('qa.suite.profile is required for a k0lmena suite');
      else if (suite.retries !== undefined && (suite.kind !== 'k0lmena' || !Number.isInteger(suite.retries) || (suite.retries as number) < 0 || (suite.retries as number) > 5)) problems.push('qa.suite.retries is a whole number from 0 to 5, for a k0lmena suite: how many times a failed scenario runs again');
      else {
        if (suite.timeoutMinutes !== undefined && !(typeof suite.timeoutMinutes === 'number' && Number.isFinite(suite.timeoutMinutes) && suite.timeoutMinutes > 0 && suite.timeoutMinutes <= MAX_SUITE_MINUTES)) problems.push(`qa.suite.timeoutMinutes is a number of minutes, up to ${MAX_SUITE_MINUTES}: how long the tests may run before they are stopped`);
        if (suite.browser !== undefined && !(SUITE_BROWSERS as readonly unknown[]).includes(suite.browser)) problems.push(`qa.suite.browser is one of ${SUITE_BROWSERS.join(', ')}`);
        if (suite.channel !== undefined && !(BROWSER_CHANNELS as readonly unknown[]).includes(suite.channel)) problems.push(`qa.suite.channel is ${BROWSER_CHANNELS.join(' or ')}: the browser installed on the worker to use instead of the one the engine downloads`);
        if (suite.channel !== undefined && suite.browser !== undefined && suite.browser !== 'chromium') problems.push('qa.suite.channel only applies to chromium: Chrome and Edge are Chromium browsers');
        if ((suite.browser !== undefined || suite.channel !== undefined) && suite.kind !== 'k0lmena') problems.push('qa.suite.browser and qa.suite.channel are for a k0lmena suite; a node-test suite starts its own browser');
      }
      const environment = raw.qa.environment;
      if (!isObject(environment)) problems.push('qa.environment is required');
      else {
        if (!isText(environment.resourceId)) problems.push('qa.environment.resourceId is required: the name of the environment');
        if (typeof environment.readyPath !== 'string') problems.push('qa.environment.readyPath is required');
        if (typeof environment.versionPath !== 'string') problems.push('qa.environment.versionPath is required ("" when the service has no version endpoint)');
        if (!isPositive(environment.readyTimeoutSeconds)) problems.push('qa.environment.readyTimeoutSeconds is a positive number');
        const manual = environment.manual;
        if (manual !== undefined) {
          if (!isObject(manual) || !isTextList(manual.steps) || manual.steps.length === 0) problems.push('qa.environment.manual.steps is the runbook the operator follows, one step per entry');
          // How long a person's lease lasts is the project's to say (section 6.3): 24 hours to claim, 120 minutes to deploy.
          if (isObject(manual) && manual.requestHours !== undefined && !isPositive(manual.requestHours)) problems.push('qa.environment.manual.requestHours is a positive number: the hours a deployment request waits to be claimed');
          if (isObject(manual) && manual.deployMinutes !== undefined && !isPositive(manual.deployMinutes)) problems.push('qa.environment.manual.deployMinutes is a positive number: the minutes a claim holds the environment before it is flagged overdue');
          if (!isText(environment.url)) problems.push('qa.environment.url is required when a person deploys the environment');
        } else {
          if (!isText(environment.composeFile)) problems.push('qa.environment.composeFile is required when the harness deploys the environment (or declare manual.steps)');
          if (!Number.isInteger(environment.port) || (environment.port as number) <= 0) problems.push('qa.environment.port is required when the harness deploys the environment');
        }
        if (environment.overlay !== undefined && !(isObject(environment.overlay) && Object.values(environment.overlay).every(isText))) problems.push('qa.environment.overlay maps a path in the build checkout to a file next to the profile');
        if (environment.buildSecrets !== undefined && !isTextList(environment.buildSecrets)) problems.push('qa.environment.buildSecrets is a list of secret names');
      }
      if (raw.qa.lead !== undefined) problems.push(...settingsProblems('qa.lead', raw.qa.lead));
      if (raw.qa.testData !== undefined) problems.push(...testDataProblems(raw.qa.testData));
      if (raw.qa.smoke !== undefined) problems.push(...smokeProblems(raw.qa.smoke));
      if (raw.qa.evidence !== undefined) problems.push(...evidenceProblems(raw.qa.evidence));
    }
  }

  if (raw.tracker !== undefined) problems.push(...trackerProfileProblems(raw.tracker));

  if (raw.tickets !== undefined && !(isObject(raw.tickets) && isText(raw.tickets.template))) problems.push('tickets.template is the file with the text of the project\'s tickets');
  problems.push(...queueSettingsProblems(raw.queue));
  if (raw.knowledge !== undefined) problems.push(...knowledgeProfileProblems(raw.knowledge));
  if (raw.codeHost !== undefined) problems.push(...codeHostProfileProblems(raw.codeHost));
  if (raw.retention !== undefined) problems.push(...retentionProblems(raw.retention));
  return problems;
}

const isUrl = (value: string): boolean => /^[a-z][a-z0-9+.-]*:\/\//i.test(value) || /^[^/\\\s]+@[^/\\\s]+:/.test(value);

export interface LoadedProfile {
  profile: ProfileFile;
  /** The files it was read from, the base first. */
  files: string[];
}

/**
 * Reads a profile and the layers on top of it, replaces its variables and resolves its paths.
 * Throws ProfileError with everything that is wrong, at once.
 */
export function loadProfileFile(file: string, options: { layers?: string[]; variables?: Record<string, string>; dataDir: string }): LoadedProfile {
  const files = [file, ...(options.layers ?? [])].map((entry) => path.resolve(entry));
  const missing = new Set<string>();
  let merged: unknown;
  for (const entry of files) {
    const variables = { ...options.variables, HARNESS_DATA_DIR: options.dataDir.replace(/\\/g, '/'), PROFILE_DIR: path.dirname(entry).replace(/\\/g, '/') };
    const layer = withResolvedPaths(substitute(readJson(entry), variables, missing, new Set()), path.dirname(entry));
    merged = merged === undefined ? layer : mergeProfiles(merged, layer);
  }
  const problems = profileProblems(merged);
  if (missing.size > 0) problems.unshift(`it uses ${[...missing].map((name) => `\${${name}}`).join(', ')}, which got no value (give it with --set NAME=value)`);
  if (problems.length > 0) throw new ProfileError(files.join(' + '), problems);
  return { profile: merged as ProfileFile, files };
}

/** A relative path in a file means relative to that file: resolved here, before the layers are merged. */
function withResolvedPaths(raw: unknown, dir: string): unknown {
  if (!isObject(raw)) return raw;
  const resolve = (value: unknown): unknown => (isText(value) && !isUrl(value) ? path.resolve(dir, value) : value);
  const result: Record<string, unknown> = { ...raw };
  if (isObject(raw.repository)) result.repository = { ...raw.repository, ...('path' in raw.repository ? { path: resolve(raw.repository.path) } : {}), ...('source' in raw.repository ? { source: resolve(raw.repository.source) } : {}) };
  if (isObject(raw.qa)) {
    const qa: Record<string, unknown> = { ...raw.qa };
    if (isObject(raw.qa.suite) && 'repo' in raw.qa.suite) qa.suite = { ...raw.qa.suite, repo: resolve(raw.qa.suite.repo) };
    if (isObject(raw.qa.environment) && isObject(raw.qa.environment.overlay)) {
      qa.environment = { ...raw.qa.environment, overlay: Object.fromEntries(Object.entries(raw.qa.environment.overlay).map(([target, source]) => [target, resolve(source)])) };
    }
    result.qa = qa;
  }
  if (isObject(raw.tickets) && 'template' in raw.tickets) result.tickets = { ...raw.tickets, template: resolve(raw.tickets.template) };
  if (isObject(raw.knowledge)) {
    const knowledge: Record<string, unknown> = { ...raw.knowledge };
    for (const key of ['dir', 'recordDir', 'template']) if (key in raw.knowledge) knowledge[key] = resolve(raw.knowledge[key]);
    if (isObject(raw.knowledge.record) && 'template' in raw.knowledge.record) knowledge.record = { ...raw.knowledge.record, template: resolve(raw.knowledge.record.template) };
    result.knowledge = knowledge;
  }
  if (isObject(raw.codeHost) && 'feedbackTemplate' in raw.codeHost) result.codeHost = { ...raw.codeHost, feedbackTemplate: resolve(raw.codeHost.feedbackTemplate) };
  return result;
}

export const contextText = (context: string | string[]): string => (Array.isArray(context) ? context.join('\n') : context);

/** The checks of a profile whose baseline has to be recorded on the base branch. */
export const baselineChecks = (checks: Check[]): Check[] => checks.filter((check) => check.kind === 'jest-baseline' && check.baseline === undefined);

// Read-only check of this machine. States and exit codes follow the doctor of AmbienteErpIA
// (.claude/tooling/doctor.mjs): it never installs or changes anything.
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { envFilePath, loadConfig, readEnvFile, REQUIRED_KEYS } from './config.ts';
import { pendingMigrations } from './db/migrate.ts';
import { createPool, type Queryable } from './db/pool.ts';
import { readChannels } from './notify.ts';
import { npmrcSecretNames, npmrcTemplate, resolveSecrets } from './secrets.ts';
import { locateOpenSpec, openSpecVersion } from './spec/openspec.ts';
import { listWorkers, workerState } from './workers.ts';

export type CheckState = 'OK' | 'FALTA' | 'DESACTUALIZADO' | 'BLOQUEADO' | 'OPCIONAL' | 'ACCION-HUMANA';

export interface CheckResult {
  id: string;
  label: string;
  state: CheckState;
  detail: string;
  fix?: string;
}

export interface MachineResources {
  cpus: number;
  totalMemoryGb: number;
  freeMemoryGb: number;
  dataDirFreeDiskGb: number | null;
}

const MIN_NODE = [22, 18] as const;
const MIN_FREE_DISK_GB = 10;

/** 0 = all good; 1 = something automatable is missing; 2 = only human actions pending; 3 = Node itself is not usable. */
export function exitCodeFor(results: CheckResult[]): number {
  if (results.some((r) => r.id === 'node' && r.state !== 'OK')) return 3;
  if (results.some((r) => r.state === 'FALTA' || r.state === 'DESACTUALIZADO')) return 1;
  if (results.some((r) => r.state === 'ACCION-HUMANA' || r.state === 'BLOQUEADO')) return 2;
  return 0;
}

interface CommandOutcome {
  state: 'ok' | 'missing' | 'blocked' | 'failed';
  stdout: string;
  stderr: string;
}

/** Runs a command without a shell. Distinguishes "not installed" from "installed but cannot run" (endpoint protection). */
function probe(command: string, args: string[], timeoutMs = 30_000): CommandOutcome {
  const result = spawnSync(command, args, { encoding: 'utf8', timeout: timeoutMs, windowsHide: true });
  const stdout = (result.stdout ?? '').trim();
  const stderr = (result.stderr ?? '').trim();
  if (result.error) {
    const code = (result.error as NodeJS.ErrnoException).code;
    return { state: code === 'ENOENT' ? 'missing' : 'blocked', stdout, stderr: stderr || String(code) };
  }
  return { state: result.status === 0 ? 'ok' : 'failed', stdout, stderr };
}

function firstLine(text: string): string {
  return text.split(/\r?\n/)[0] ?? '';
}

function commandCheck(id: string, label: string, command: string, args: string[], fix: string): CheckResult {
  const outcome = probe(command, args);
  if (outcome.state === 'ok') return { id, label, state: 'OK', detail: firstLine(outcome.stdout) };
  if (outcome.state === 'missing') return { id, label, state: 'FALTA', detail: `${command} is not on PATH`, fix };
  if (outcome.state === 'blocked') {
    return { id, label, state: 'BLOQUEADO', detail: `installed but cannot run (${outcome.stderr})`, fix: 'Ask IT to allow the executable under endpoint protection.' };
  }
  return { id, label, state: 'FALTA', detail: firstLine(outcome.stderr || outcome.stdout), fix };
}

function checkNode(): CheckResult {
  const [major = 0, minor = 0] = process.versions.node.split('.').map(Number);
  const ok = major > MIN_NODE[0] || (major === MIN_NODE[0] && minor >= MIN_NODE[1]);
  return ok
    ? { id: 'node', label: 'Node', state: 'OK', detail: process.version }
    : { id: 'node', label: 'Node', state: 'FALTA', detail: `${process.version} < ${MIN_NODE.join('.')} (needed to run TypeScript directly)`, fix: 'Install Node 22.18 or later (24 LTS recommended).' };
}

function checkDockerDaemon(): CheckResult {
  const outcome = probe('docker', ['info', '--format', '{{.ServerVersion}}']);
  if (outcome.state === 'ok' && outcome.stdout) return { id: 'docker-daemon', label: 'Docker service', state: 'OK', detail: `server ${outcome.stdout}` };
  if (outcome.state === 'missing') return { id: 'docker-daemon', label: 'Docker service', state: 'FALTA', detail: 'docker is not on PATH', fix: 'Install Docker Desktop.' };
  return { id: 'docker-daemon', label: 'Docker service', state: 'ACCION-HUMANA', detail: 'the Docker service is not running', fix: 'Start Docker Desktop.' };
}

function checkClaudeAuth(): CheckResult {
  const outcome = probe('claude', ['auth', 'status', '--json']);
  if (outcome.state !== 'ok' && outcome.state !== 'failed') {
    return { id: 'claude-auth', label: 'Claude Code session', state: 'FALTA', detail: 'claude is not available', fix: 'Install Claude Code.' };
  }
  try {
    const status = JSON.parse(outcome.stdout) as { loggedIn?: boolean; authMethod?: string; subscriptionType?: string };
    // Only non-personal fields are reported: never the email or the organization.
    if (status.loggedIn) {
      return { id: 'claude-auth', label: 'Claude Code session', state: 'OK', detail: `${status.authMethod ?? 'unknown method'}, ${status.subscriptionType ?? 'no subscription type'}` };
    }
  } catch {
    // Falls through to the human action below.
  }
  return { id: 'claude-auth', label: 'Claude Code session', state: 'ACCION-HUMANA', detail: 'not signed in', fix: 'Run: claude auth login' };
}

export function checkEnvFile(file = envFilePath()): CheckResult {
  const values = readEnvFile(file);
  if (!values) return { id: 'env-file', label: 'Env file', state: 'FALTA', detail: `${file} does not exist`, fix: 'Run: npm run harness -- init' };
  const missing = REQUIRED_KEYS.filter((key) => !values[key]);
  if (missing.length > 0) return { id: 'env-file', label: 'Env file', state: 'FALTA', detail: `${file} lacks ${missing.join(', ')}`, fix: 'Add the missing keys or recreate the file with init.' };
  // The detail names the file only: values are never printed.
  return { id: 'env-file', label: 'Env file', state: 'OK', detail: file };
}

/** Projects with private npm packages need the token file; its content is never read here. */
export function checkNpmTokenFile(file = envFilePath()): CheckResult {
  // With an npm configuration of its own, that check covers every secret it references, this one included.
  if (process.env.HARNESS_NPMRC_FILE ?? readEnvFile(file)?.HARNESS_NPMRC_FILE) return { id: 'npm-token', label: 'npm token', state: 'OPCIONAL', detail: 'not checked on its own: the npm configuration below names the secrets it needs' };
  const tokenFile = process.env.HARNESS_NPM_TOKEN_FILE ?? readEnvFile(file)?.HARNESS_NPM_TOKEN_FILE;
  if (!tokenFile) return { id: 'npm-token', label: 'npm token', state: 'OPCIONAL', detail: 'HARNESS_NPM_TOKEN_FILE not set; needed by projects with private npm packages' };
  if (!fs.existsSync(tokenFile) || fs.statSync(tokenFile).size === 0) return { id: 'npm-token', label: 'npm token', state: 'FALTA', detail: 'HARNESS_NPM_TOKEN_FILE points to a missing or empty file', fix: `Fix the path in ${file}.` };
  return { id: 'npm-token', label: 'npm token', state: 'OK', detail: `file present (${tokenFile})` };
}

/**
 * A registry of private packages other than the public one (WP-ADR-043): the npmrc template and the
 * file of every secret it references. Nothing is reported while no template is configured.
 */
export function checkNpmrc(file = envFilePath()): CheckResult[] {
  const env = { ...process.env, HARNESS_ENV_FILE: file };
  const configured = process.env.HARNESS_NPMRC_FILE ?? readEnvFile(file)?.HARNESS_NPMRC_FILE;
  if (!configured) return [];
  const label = 'npm configuration';
  try {
    const names = npmrcSecretNames(npmrcTemplate(env));
    resolveSecrets(names, env);
    return [{ id: 'npmrc', label, state: 'OK', detail: `template ${configured}; ${names.length > 0 ? `secrets present: ${names.join(', ')}` : 'it references no secret'}` }];
  } catch (error) {
    return [{ id: 'npmrc', label, state: 'FALTA', detail: (error as Error).message, fix: `Fix it in ${file}.` }];
  }
}

/** Projects that register their bugs in Redmine need the API key file (WP-ADR-031); its content is never read here. */
export function checkRedmineKeyFile(file = envFilePath()): CheckResult {
  const keyFile = process.env.HARNESS_REDMINE_KEY_FILE ?? readEnvFile(file)?.HARNESS_REDMINE_KEY_FILE;
  if (!keyFile) return { id: 'redmine-key', label: 'Redmine API key', state: 'OPCIONAL', detail: 'HARNESS_REDMINE_KEY_FILE not set; needed to create the tickets you approve' };
  if (!fs.existsSync(keyFile) || fs.statSync(keyFile).size === 0) return { id: 'redmine-key', label: 'Redmine API key', state: 'FALTA', detail: 'HARNESS_REDMINE_KEY_FILE points to a missing or empty file', fix: `Fix the path in ${file}.` };
  return { id: 'redmine-key', label: 'Redmine API key', state: 'OK', detail: `file present (${keyFile})` };
}

/**
 * The channels this machine declares besides the file and the desktop (WP-ADR-054). Nothing is
 * reported while no channels file is configured; nothing is sent, and no address is read into a message.
 */
export function checkNotifyChannels(file = envFilePath()): CheckResult[] {
  const configured = process.env.HARNESS_NOTIFY_FILE ?? readEnvFile(file)?.HARNESS_NOTIFY_FILE;
  if (!configured) return [];
  const label = 'Notification channels';
  try {
    const channels = readChannels(configured);
    const names = channels.filter((channel) => channel.kind === 'webhook').map((channel) => channel.urlSecret!);
    resolveSecrets(names, { ...process.env, HARNESS_ENV_FILE: file });
    return [{ id: 'notify-channels', label, state: 'OK', detail: channels.length > 0 ? channels.map((channel) => `${channel.name} (${channel.kind})`).join(', ') : 'the file declares none' }];
  } catch (error) {
    return [{ id: 'notify-channels', label, state: 'FALTA', detail: (error as Error).message.split('\n').join(' '), fix: `Fix it, or the path in ${file}. Then: npm run harness -- notify channels` }];
  }
}

/** A worker is optional (items can be processed with --until-idle); running unattended needs one alive. */
async function checkWorker(pool: Queryable): Promise<CheckResult> {
  const now = new Date();
  const alive = (await listWorkers(pool)).filter((w) => workerState(w, now) === 'alive');
  if (alive.length > 0) return { id: 'worker', label: 'Worker', state: 'OK', detail: alive.map((w) => `${w.workerId} pid ${w.pid}${w.currentItem ? `, on ${w.currentItem}` : ', idle'}`).join('; ') };
  return { id: 'worker', label: 'Worker', state: 'OPCIONAL', detail: 'no worker running', fix: 'Run: npm run harness -- worker start' };
}

/** Only spec items need the OpenSpec CLI (WP-ADR-028); everything else runs without it. */
async function checkOpenSpec(): Promise<CheckResult> {
  const fix = 'Run: npm install -g @fission-ai/openspec (or set HARNESS_OPENSPEC_BIN in the env file)';
  const bin = await locateOpenSpec();
  if (!bin) return { id: 'openspec', label: 'OpenSpec CLI', state: 'OPCIONAL', detail: 'not found; needed only by spec items', fix };
  const version = await openSpecVersion(bin);
  return version
    ? { id: 'openspec', label: 'OpenSpec CLI', state: 'OK', detail: `${version} (${bin})` }
    : { id: 'openspec', label: 'OpenSpec CLI', state: 'FALTA', detail: `${bin} does not run`, fix };
}

async function checkDatabase(): Promise<CheckResult[]> {
  let config;
  try {
    config = loadConfig();
  } catch (error) {
    return [{ id: 'postgres', label: 'PostgreSQL', state: 'FALTA', detail: (error as Error).message, fix: 'Run: npm run harness -- init' }];
  }
  const pool = createPool(config.databaseUrl, 1);
  try {
    const version = await pool.query<{ version: string }>("SELECT current_setting('server_version') AS version");
    const pending = await pendingMigrations(pool);
    return [
      { id: 'postgres', label: 'PostgreSQL', state: 'OK', detail: `server ${version.rows[0]?.version} on port ${config.pgPort}` },
      pending.length === 0
        ? { id: 'migrations', label: 'Migrations', state: 'OK', detail: 'all applied' }
        : { id: 'migrations', label: 'Migrations', state: 'FALTA', detail: `pending: ${pending.join(', ')}`, fix: 'Run: npm run harness -- db migrate' },
      ...(pending.length === 0 ? [await checkWorker(pool)] : []),
    ];
  } catch (error) {
    return [{ id: 'postgres', label: 'PostgreSQL', state: 'FALTA', detail: (error as Error).message, fix: 'Run: npm run harness -- db up' }];
  } finally {
    await pool.end();
  }
}

function checkDataDir(): CheckResult {
  let dataDir: string;
  try {
    dataDir = loadConfig().dataDir;
  } catch (error) {
    return { id: 'data-dir', label: 'Data directory', state: 'FALTA', detail: (error as Error).message, fix: 'Run: npm run harness -- init' };
  }
  try {
    fs.mkdirSync(dataDir, { recursive: true });
    const probeFile = path.join(dataDir, `.doctor-${process.pid}`);
    fs.writeFileSync(probeFile, 'ok');
    fs.rmSync(probeFile);
    return { id: 'data-dir', label: 'Data directory', state: 'OK', detail: dataDir };
  } catch (error) {
    return { id: 'data-dir', label: 'Data directory', state: 'FALTA', detail: `${dataDir} is not writable: ${(error as Error).message}` };
  }
}

const toGb = (bytes: number): number => Math.round((bytes / 1024 ** 3) * 10) / 10;

export function machineResources(dataDir: string | null): MachineResources {
  let dataDirFreeDiskGb: number | null = null;
  if (dataDir && fs.existsSync(dataDir)) {
    const stats = fs.statfsSync(dataDir);
    dataDirFreeDiskGb = toGb(stats.bavail * stats.bsize);
  }
  return {
    cpus: os.availableParallelism(),
    totalMemoryGb: toGb(os.totalmem()),
    freeMemoryGb: toGb(os.freemem()),
    dataDirFreeDiskGb,
  };
}

function checkResources(resources: MachineResources): CheckResult {
  const detail = `${resources.cpus} logical CPUs, ${resources.totalMemoryGb} GB RAM (${resources.freeMemoryGb} GB free), ` +
    `${resources.dataDirFreeDiskGb ?? '?'} GB free disk on the data directory`;
  if (resources.dataDirFreeDiskGb !== null && resources.dataDirFreeDiskGb < MIN_FREE_DISK_GB) {
    return { id: 'resources', label: 'Resources', state: 'ACCION-HUMANA', detail, fix: `Free disk space: less than ${MIN_FREE_DISK_GB} GB available.` };
  }
  return { id: 'resources', label: 'Resources', state: 'OK', detail };
}

export async function runDoctor(): Promise<{ results: CheckResult[]; resources: MachineResources; exitCode: number }> {
  const results: CheckResult[] = [
    checkNode(),
    commandCheck('git', 'git', 'git', ['--version'], 'Install Git for Windows.'),
    commandCheck('docker-client', 'Docker client', 'docker', ['--version'], 'Install Docker Desktop.'),
    checkDockerDaemon(),
    commandCheck('claude', 'Claude Code', 'claude', ['--version'], 'Install Claude Code.'),
    checkClaudeAuth(),
    await checkOpenSpec(),
    checkEnvFile(),
    checkNpmTokenFile(),
    ...checkNpmrc(),
    checkRedmineKeyFile(),
    ...checkNotifyChannels(),
    ...(await checkDatabase()),
    checkDataDir(),
  ];
  let dataDir: string | null = null;
  try {
    dataDir = loadConfig().dataDir;
  } catch {
    dataDir = null;
  }
  const resources = machineResources(dataDir);
  results.push(checkResources(resources));
  return { results, resources, exitCode: exitCodeFor(results) };
}

export function formatReport(results: CheckResult[]): string {
  const width = Math.max(...results.map((r) => r.label.length));
  const lines = results.map((r) => {
    const line = `${r.state.padEnd(13)} ${r.label.padEnd(width)}  ${r.detail}`;
    return r.fix && r.state !== 'OK' ? `${line}\n${' '.repeat(14 + width)}  -> ${r.fix}` : line;
  });
  return lines.join('\n');
}

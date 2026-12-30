// Configuration is read from an env file that lives outside the repository and outside the data
// directory (WP-ADR-008). Process environment variables take precedence over the file.
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseEnv } from 'node:util';

export const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

const PG_USER = 'harness';
const PG_DATABASE = 'harness';
const PG_HOST = '127.0.0.1';
const DEFAULT_PG_PORT = 45432;

export const REQUIRED_KEYS = ['HARNESS_PG_PASSWORD', 'HARNESS_DATA_DIR'] as const;

export interface HarnessConfig {
  envFile: string;
  pgPort: number;
  databaseUrl: string;
  dataDir: string;
  /** Docker Compose project of the state database; another one lets a second instance run (WP-ADR-025). */
  composeProject: string;
  /** Notification channels besides the file, comma separated, such as "windows" (WP-ADR-027). */
  notify: string | undefined;
  /** The file that declares this machine's other channels: a chat, a phone, a program (WP-ADR-054). */
  notifyFile: string | undefined;
  /** How often a worker renews its leases, and how long one lasts without being renewed (section 6.3; WP-ADR-059). */
  heartbeatSeconds: number;
  leaseTtlSeconds: number;
}

/** The initial values of section 6.3: a heartbeat every 30 s, and a lease that expires 180 s after the last one. */
export const DEFAULT_HEARTBEAT_SECONDS = 30;
export const DEFAULT_LEASE_TTL_SECONDS = 180;
/** A worker is taken for alive while it was seen within 90 s (workers.ts): its heartbeat cannot be slower than a third of that. */
export const MAX_HEARTBEAT_SECONDS = 30;
export const MIN_HEARTBEAT_SECONDS = 5;
export const MAX_LEASE_TTL_SECONDS = 3600;

/**
 * The lease timing of a worker, from what the env file says. A lease must survive two missed
 * heartbeats: a machine busy for a moment is not a dead worker.
 */
export function leaseTiming(heartbeat: string | undefined, ttl: string | undefined): { heartbeatSeconds: number; leaseTtlSeconds: number } {
  const heartbeatSeconds = heartbeat === undefined ? DEFAULT_HEARTBEAT_SECONDS : Number(heartbeat);
  if (!Number.isInteger(heartbeatSeconds) || heartbeatSeconds < MIN_HEARTBEAT_SECONDS || heartbeatSeconds > MAX_HEARTBEAT_SECONDS) {
    throw new ConfigError(`HARNESS_HEARTBEAT_SECONDS is a whole number from ${MIN_HEARTBEAT_SECONDS} to ${MAX_HEARTBEAT_SECONDS}: ${heartbeat}`);
  }
  const leaseTtlSeconds = ttl === undefined ? Math.max(DEFAULT_LEASE_TTL_SECONDS, heartbeatSeconds * 3) : Number(ttl);
  if (!Number.isInteger(leaseTtlSeconds) || leaseTtlSeconds < heartbeatSeconds * 3 || leaseTtlSeconds > MAX_LEASE_TTL_SECONDS) {
    throw new ConfigError(`HARNESS_LEASE_TTL_SECONDS is a whole number from ${heartbeatSeconds * 3} (three heartbeats of ${heartbeatSeconds} s) to ${MAX_LEASE_TTL_SECONDS}: ${ttl}`);
  }
  return { heartbeatSeconds, leaseTtlSeconds };
}

export class ConfigError extends Error {
  override name = 'ConfigError';
}

export function envFilePath(env: NodeJS.ProcessEnv = process.env): string {
  return env.HARNESS_ENV_FILE ?? path.join(os.homedir(), '.harness', 'harness.env');
}

export function readEnvFile(file: string): Record<string, string> | undefined {
  if (!fs.existsSync(file)) return undefined;
  const parsed = parseEnv(fs.readFileSync(file, 'utf8'));
  const values: Record<string, string> = {};
  for (const [key, value] of Object.entries(parsed)) if (value !== undefined) values[key] = value;
  return values;
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): HarnessConfig {
  const envFile = envFilePath(env);
  const fromFile = readEnvFile(envFile) ?? {};
  const get = (key: string): string | undefined => env[key] ?? fromFile[key];

  const missing = REQUIRED_KEYS.filter((key) => !get(key));
  if (missing.length > 0) {
    throw new ConfigError(
      `Missing ${missing.join(', ')}. Run "npm run harness -- init" (env file: ${envFile}).`,
    );
  }

  const pgPort = Number(get('HARNESS_PG_PORT') ?? DEFAULT_PG_PORT);
  if (!Number.isInteger(pgPort) || pgPort <= 0) throw new ConfigError(`HARNESS_PG_PORT is not a port: ${get('HARNESS_PG_PORT')}`);

  const password = get('HARNESS_PG_PASSWORD') as string;
  return {
    envFile,
    pgPort,
    databaseUrl: buildDatabaseUrl(password, pgPort, PG_DATABASE),
    dataDir: path.resolve(get('HARNESS_DATA_DIR') as string),
    composeProject: get('HARNESS_COMPOSE_PROJECT') ?? 'harness',
    notify: get('HARNESS_NOTIFY'),
    notifyFile: get('HARNESS_NOTIFY_FILE') ? path.resolve(get('HARNESS_NOTIFY_FILE') as string) : undefined,
    ...leaseTiming(get('HARNESS_HEARTBEAT_SECONDS'), get('HARNESS_LEASE_TTL_SECONDS')),
  };
}

export function buildDatabaseUrl(password: string, port: number, database: string): string {
  return `postgresql://${PG_USER}:${encodeURIComponent(password)}@${PG_HOST}:${port}/${database}`;
}

/** Same server and credentials, another database (used by the tests). */
export function databaseUrlFor(config: HarnessConfig, database: string): string {
  const url = new URL(config.databaseUrl);
  url.pathname = `/${database}`;
  return url.toString();
}

export function defaultEnvFileContent(): string {
  const dataDir = path.resolve(REPO_ROOT, '..', 'harness-data');
  return [
    '# Harness local configuration. Not versioned: it holds a secret.',
    `HARNESS_PG_PORT=${DEFAULT_PG_PORT}`,
    `HARNESS_PG_PASSWORD=${crypto.randomBytes(24).toString('hex')}`,
    `HARNESS_DATA_DIR=${dataDir}`,
    '',
  ].join('\n');
}

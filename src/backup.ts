// Backup and restore (WP-ADR-010, WP-ADR-025). Moving the harness, to the NAS or anywhere, is a
// database dump plus a copy of the data directory plus the same Compose file. The rehearsal of the
// move is restoring into a clean folder and database on this machine.
//
// History is never rewritten: events (hash chain) and decided approvals keep the paths they had. Only
// tables that hold state the harness will use again get their data directory paths relocated.
import { spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { REPO_ROOT, type HarnessConfig } from './config.ts';
import { migrate } from './db/migrate.ts';
import type { Pool, Queryable } from './db/pool.ts';
import { emit, tx, type Actor } from './events.ts';
import { git } from './git.ts';

export const BACKUP_FORMAT = 1;
const MANIFEST = 'manifest.json';
const DUMP = 'db.dump';

/**
 * Not copied: worktrees are rebuilt per item, dependencies are reinstalled (suites/ holds only the
 * installed dependencies of suite engines), experiments are not harness state.
 */
const SKIPPED_TOP_LEVEL = new Set(['workspaces', 'experiments', 'suites']);

export interface BackupManifest {
  format: number;
  createdAt: string;
  sourceDataDir: string;
  harnessCommit: string | null;
  events: { count: number; lastSeq: number; lastHash: string | null };
  files: Record<string, { sha256: string; bytes: number }>;
}

/** Path relative to the data directory, with forward slashes; true when it belongs in a backup. */
export function shouldCopy(relative: string): boolean {
  const parts = relative.split(/[\\/]/).filter(Boolean);
  if (parts.length > 0 && SKIPPED_TOP_LEVEL.has(parts[0]!)) return false;
  return !parts.includes('node_modules');
}

const windowsStyle = (dir: string): boolean => /^[A-Za-z]:[\\/]/.test(dir) || dir.includes('\\');

/**
 * Moves a path that lies under `from` to the same place under `to`, with the separators of `to`.
 * Windows paths compare without case. Anything else is returned as it was.
 */
export function relocatePath(value: string, from: string, to: string): string {
  const fromNorm = from.replace(/[\\/]+$/, '');
  const fromWindows = windowsStyle(fromNorm);
  const head = value.slice(0, fromNorm.length);
  const same = fromWindows ? head.replace(/\\/g, '/').toLowerCase() === fromNorm.replace(/\\/g, '/').toLowerCase() : head === fromNorm;
  const next = value.charAt(fromNorm.length);
  if (!same || (next !== '' && next !== '/' && next !== '\\')) return value;
  const separator = windowsStyle(to) ? '\\' : '/';
  const rest = value.slice(fromNorm.length).split(/[\\/]+/).filter(Boolean);
  return [to.replace(/[\\/]+$/, ''), ...rest].join(separator);
}

/** relocatePath applied to every string inside a JSON value. */
export function relocateValue(value: unknown, from: string, to: string): unknown {
  if (typeof value === 'string') return relocatePath(value, from, to);
  if (Array.isArray(value)) return value.map((entry) => relocateValue(entry, from, to));
  if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).map(([key, entry]) => [key, relocateValue(entry, from, to)]));
  return value;
}

/** Tables with state the harness reads again, and the columns that may hold data directory paths. */
const RELOCATED: Array<{ table: string; key: string; columns: string[] }> = [
  { table: 'projects', key: 'id', columns: ['profile'] },
  { table: 'work_items', key: 'id', columns: ['envelope'] },
  { table: 'runs', key: 'run_id', columns: ['raw_path', 'envelope', 'notes'] },
  { table: 'artifacts', key: 'id', columns: ['path'] },
];
const TEXT_COLUMNS = new Set(['raw_path', 'path']);

export async function relocateDatabase(db: Queryable, from: string, to: string): Promise<Record<string, number>> {
  const changed: Record<string, number> = {};
  for (const { table, key, columns } of RELOCATED) {
    const { rows } = await db.query<Record<string, unknown>>(`SELECT ${[key, ...columns].join(', ')} FROM ${table}`);
    let count = 0;
    for (const row of rows) {
      const updates = columns.filter((column) => row[column] !== null && JSON.stringify(relocateValue(row[column], from, to)) !== JSON.stringify(row[column]));
      if (updates.length === 0) continue;
      const values = updates.map((column) => {
        const moved = relocateValue(row[column], from, to);
        return TEXT_COLUMNS.has(column) ? moved : JSON.stringify(moved);
      });
      await db.query(`UPDATE ${table} SET ${updates.map((column, i) => `${column} = $${i + 2}`).join(', ')} WHERE ${key} = $1`, [row[key], ...values]);
      count++;
    }
    changed[table] = count;
  }
  return changed;
}

export function composeBase(config: HarnessConfig): string[] {
  return ['compose', '-p', config.composeProject, '--env-file', config.envFile, '-f', path.join(REPO_ROOT, 'compose.yaml')];
}

function docker(config: HarnessConfig, args: string[], input?: Buffer): Buffer {
  const result = spawnSync('docker', [...composeBase(config), ...args], { input, maxBuffer: 2 * 1024 ** 3, windowsHide: true });
  if (result.error) throw result.error;
  if (result.status !== 0) throw new Error(`docker ${args.slice(0, 4).join(' ')} failed (${result.status}): ${result.stderr.toString().trim().slice(-800)}`);
  return result.stdout;
}

const sha256File = (file: string): string => crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');

function listFiles(dir: string, base = dir): string[] {
  const files: string[] = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) files.push(...listFiles(full, base));
    else if (entry.isFile()) files.push(path.relative(base, full).split(path.sep).join('/'));
  }
  return files;
}

function harnessCommit(): string | null {
  try {
    return git(REPO_ROOT, 'rev-parse', 'HEAD');
  } catch {
    return null;
  }
}

async function chainHead(db: Queryable): Promise<BackupManifest['events']> {
  const { rows } = await db.query<{ count: string; seq: string | null; hash: string | null }>(
    'SELECT (SELECT count(*) FROM events) AS count, seq, hash FROM events ORDER BY seq DESC LIMIT 1',
  );
  return { count: Number(rows[0]?.count ?? 0), lastSeq: Number(rows[0]?.seq ?? 0), lastHash: rows[0]?.hash ?? null };
}

/** Refuses while a worker holds a lease: a dump taken mid-item would not match the files. */
async function assertQuiet(db: Queryable, now: Date): Promise<void> {
  const { rows } = await db.query<{ n: string }>("SELECT count(*) AS n FROM leases WHERE status = 'active' AND holder_kind <> 'human' AND expires_at > $1", [now]);
  if (Number(rows[0]?.n) > 0) throw new Error('A worker holds a lease. Stop the workers (or wait for them to finish) before taking a backup.');
}

/** Dumps the database and copies the data directory into a new folder under `parentDir`. */
export async function createBackup(db: Pool, config: HarnessConfig, parentDir: string, now: Date, actor: Actor): Promise<{ dir: string; manifest: BackupManifest }> {
  await assertQuiet(db, now);
  const stamp = now.toISOString().replace(/[-:]/g, '').replace(/\..*$/, '').replace('T', '-');
  const dir = path.resolve(parentDir, `harness-backup-${stamp}`);
  if (fs.existsSync(dir)) throw new Error(`${dir} already exists.`);
  if (dir.toLowerCase().startsWith(`${config.dataDir.toLowerCase()}${path.sep}`)) throw new Error('The backup cannot go inside the data directory it copies.');

  // The backup itself is part of the history, and of the dump.
  await tx(db, async (client) => {
    emit(client, { type: 'harness.backup_created', actor, occurredAt: now, payload: { dir, sourceDataDir: config.dataDir } });
  });
  const events = await chainHead(db);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, DUMP), docker(config, ['exec', '-T', 'postgres', 'pg_dump', '-U', 'harness', '-d', 'harness', '-Fc']));
  fs.cpSync(config.dataDir, path.join(dir, 'data'), {
    recursive: true,
    filter: (source) => shouldCopy(path.relative(config.dataDir, source)),
  });

  const files: BackupManifest['files'] = {};
  for (const file of listFiles(dir)) files[file] = { sha256: sha256File(path.join(dir, file)), bytes: fs.statSync(path.join(dir, file)).size };
  const manifest: BackupManifest = { format: BACKUP_FORMAT, createdAt: now.toISOString(), sourceDataDir: config.dataDir, harnessCommit: harnessCommit(), events, files };
  fs.writeFileSync(path.join(dir, MANIFEST), `${JSON.stringify(manifest, null, 2)}\n`);
  return { dir, manifest };
}

/** Problems found when the backup's files are compared with its manifest; empty when intact. */
export function verifyBackup(dir: string): string[] {
  const manifestFile = path.join(dir, MANIFEST);
  if (!fs.existsSync(manifestFile)) return [`${MANIFEST} is missing`];
  const manifest = JSON.parse(fs.readFileSync(manifestFile, 'utf8')) as BackupManifest;
  if (manifest.format !== BACKUP_FORMAT) return [`backup format ${manifest.format} is not ${BACKUP_FORMAT}`];
  const problems: string[] = [];
  const present = new Set(listFiles(dir).filter((file) => file !== MANIFEST));
  for (const [file, expected] of Object.entries(manifest.files)) {
    if (!present.delete(file)) problems.push(`${file} is missing`);
    else if (sha256File(path.join(dir, file)) !== expected.sha256) problems.push(`${file} does not match its hash`);
  }
  for (const extra of present) problems.push(`${extra} is not in the manifest`);
  return problems;
}

export interface RestoreResult {
  manifest: BackupManifest;
  relocated: Record<string, number>;
  migrations: string[];
}

/**
 * Restores a backup into the data directory and database of `config`, which must both be empty.
 * Starts the database of `config` if needed; relocates paths; then applies newer migrations, if any.
 */
export async function restoreBackup(config: HarnessConfig, connect: () => Pool, backupDir: string, now: Date, actor: Actor, log: (message: string) => void): Promise<RestoreResult> {
  const problems = verifyBackup(backupDir);
  if (problems.length > 0) throw new Error(`The backup is not intact:\n- ${problems.join('\n- ')}`);
  const manifest = JSON.parse(fs.readFileSync(path.join(backupDir, MANIFEST), 'utf8')) as BackupManifest;
  if (fs.existsSync(config.dataDir) && fs.readdirSync(config.dataDir).length > 0) throw new Error(`The data directory ${config.dataDir} is not empty.`);

  log(`Starting the database (Compose project ${config.composeProject})`);
  docker(config, ['up', '-d', '--wait']);
  const pool = connect();
  try {
    const { rows } = await pool.query<{ n: string }>("SELECT count(*) AS n FROM information_schema.tables WHERE table_schema = 'public'");
    if (Number(rows[0]?.n) > 0) throw new Error('The database is not empty: restore only into a new one.');

    log('Restoring the database dump');
    docker(config, ['exec', '-T', 'postgres', 'pg_restore', '-U', 'harness', '-d', 'harness', '--no-owner', '--exit-on-error'], fs.readFileSync(path.join(backupDir, DUMP)));
    log(`Copying the data directory to ${config.dataDir}`);
    fs.cpSync(path.join(backupDir, 'data'), config.dataDir, { recursive: true });
    const projectsDir = path.join(config.dataDir, 'projects');
    for (const name of fs.existsSync(projectsDir) ? fs.readdirSync(projectsDir) : []) {
      if (fs.existsSync(path.join(projectsDir, name, '.git'))) git(path.join(projectsDir, name), 'worktree', 'prune');
    }

    log(`Relocating paths from ${manifest.sourceDataDir} to ${config.dataDir}`);
    const relocated = await relocateDatabase(pool, manifest.sourceDataDir, config.dataDir);
    const migrations = await migrate(pool);
    await tx(pool, async (client) => {
      emit(client, { type: 'harness.restored', actor, occurredAt: now, payload: { from: backupDir, sourceDataDir: manifest.sourceDataDir, dataDir: config.dataDir, relocated, migrations } });
    });
    return { manifest, relocated, migrations };
  } finally {
    await pool.end();
  }
}

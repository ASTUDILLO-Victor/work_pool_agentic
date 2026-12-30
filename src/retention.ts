// Retention of evidence and logs (QA.txt section 10; WP-ADR-058). Evidence with videos and traces
// grows, and nothing in the harness removed it. This module says what is past the days its project
// keeps it, and removes it only when a person asks: nothing here runs on its own.
//
// What is kept whatever the days: the event ledger, every row of the database (items, runs,
// approvals, deployments), and the hash of each evidence file: its row in `artifacts` and the manifest
// of its package stay, so what the evidence was can still be told.
//
// The clock of an item starts when its whole chain is closed: evidence a person has not decided on
// yet is never old.
import fs from 'node:fs';
import path from 'node:path';
import type { Pool, Queryable } from './db/pool.ts';
import { emit, tx, type Actor } from './events.ts';
import type { ProjectProfile } from './projects.ts';

export type RetentionDays = number | 'forever';

export interface RetentionSettings {
  /** Evidence packages, deployment packages and what a QA run left in its working folder. Default 90 days. */
  evidenceDays?: RetentionDays;
  /** What each agent run wrote (request, output, guard log) and the log files of the workers. Default 180 days. */
  logsDays?: RetentionDays;
}

export const DEFAULT_RETENTION: Required<RetentionSettings> = { evidenceDays: 90, logsDays: 180 };
const DAY_MS = 86_400_000;
const MANIFEST = 'manifest.json';
const OPEN_STATUSES = ['queued', 'leased', 'running', 'waiting_dependency', 'awaiting_approval', 'retry_scheduled'];

const isDays = (value: unknown): boolean => value === 'forever' || (typeof value === 'number' && Number.isInteger(value) && value >= 1 && value <= 36_500);

/** Everything wrong with the retention block of a profile. */
export function retentionProblems(value: unknown): string[] {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return ['retention is an object: { evidenceDays?, logsDays? }'];
  const retention = value as Record<string, unknown>;
  return (['evidenceDays', 'logsDays'] as const)
    .filter((key) => retention[key] !== undefined && !isDays(retention[key]))
    .map((key) => `retention.${key} is a whole number of days, 1 or more, or "forever"`);
}

export type RetainedKind = 'evidence' | 'deployment' | 'workdir' | 'run-logs' | 'worker-log';

/** Where each kind lives under the data directory, and which of the two periods applies to it. */
const KINDS: Array<{ kind: Exclude<RetainedKind, 'worker-log'>; folder: string; period: keyof RetentionSettings }> = [
  { kind: 'evidence', folder: 'evidence', period: 'evidenceDays' },
  { kind: 'deployment', folder: 'deployments', period: 'evidenceDays' },
  { kind: 'workdir', folder: 'qa', period: 'evidenceDays' },
  { kind: 'run-logs', folder: 'runs', period: 'logsDays' },
];
const WORKER_LOGS = 'logs';

export interface RetentionEntry {
  kind: RetainedKind;
  projectId: string | null;
  itemId: string | null;
  /** The folder of the item, or the log file. */
  path: string;
  files: number;
  bytes: number;
  /** When its chain closed; for a worker log, when it was last written. */
  since: Date;
  /** The days its project keeps it. */
  days: number;
}

export interface RetentionPlan {
  at: Date;
  entries: RetentionEntry[];
  /** Items with something on disk that stays: their chain still has open work, or their project keeps it forever. */
  kept: { open: number; forever: number; young: number };
}

/** Inside `root`, and not `root` itself: nothing is ever removed by a path that climbs out. */
export function isInside(root: string, target: string): boolean {
  const base = path.resolve(root);
  const full = path.resolve(target);
  return full !== base && full.startsWith(base + path.sep);
}

function isLink(full: string): boolean {
  try {
    if (fs.lstatSync(full).isSymbolicLink()) return true;
    const parent = fs.realpathSync.native(path.dirname(full));
    return fs.realpathSync.native(full).toLowerCase() !== path.join(parent, path.basename(full)).toLowerCase();
  } catch {
    return false;
  }
}

/** Files and bytes under a folder, without following links. `keep` names entries of the folder itself that are not counted. */
function measure(dir: string, keep: string[] = []): { files: number; bytes: number } {
  let files = 0;
  let bytes = 0;
  const visit = (folder: string, top: boolean): void => {
    for (const entry of fs.readdirSync(folder, { withFileTypes: true })) {
      if (top && keep.includes(entry.name)) continue;
      const full = path.join(folder, entry.name);
      if (isLink(full)) files++;
      else if (entry.isDirectory()) visit(full, false);
      else {
        files++;
        bytes += fs.lstatSync(full).size;
      }
    }
  };
  visit(dir, true);
  return { files, bytes };
}

function unlink(full: string): void {
  try {
    fs.unlinkSync(full);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EPERM' && (error as NodeJS.ErrnoException).code !== 'EISDIR') throw error;
    try {
      // A read-only file, as git leaves its objects.
      fs.chmodSync(full, 0o666);
      fs.unlinkSync(full);
    } catch {
      // Or a junction, which is removed as the empty folder it looks like; its target is not touched.
      fs.rmdirSync(full);
    }
  }
}

/** Removes what a folder holds, never what a link in it points to. Entries of the folder named in `keep` stay. */
function removeTree(dir: string, keep: string[] = []): void {
  const visit = (folder: string, top: boolean): void => {
    for (const entry of fs.readdirSync(folder, { withFileTypes: true })) {
      if (top && keep.includes(entry.name)) continue;
      const full = path.join(folder, entry.name);
      if (isLink(full)) unlink(full);
      else if (entry.isDirectory()) {
        visit(full, false);
        fs.rmdirSync(full);
      } else unlink(full);
    }
  };
  visit(dir, true);
  if (fs.readdirSync(dir).length === 0) fs.rmdirSync(dir);
}

interface ItemRow {
  id: string;
  project_id: string;
  closed_at: Date;
  open: boolean;
}

/** Every item with the moment its chain closed, and whether that chain still has work to do or to decide. */
async function itemsWithChains(db: Queryable, projectId: string | undefined): Promise<ItemRow[]> {
  const { rows } = await db.query<ItemRow>(
    `WITH RECURSIVE chain AS (
       SELECT id, id AS root FROM work_items WHERE parent_id IS NULL
       UNION ALL
       SELECT w.id, c.root FROM work_items w JOIN chain c ON w.parent_id = c.id
     ),
     roots AS (
       SELECT c.root, max(w.updated_at) AS closed_at, bool_or(w.status = ANY($2::text[])) AS open
       FROM chain c JOIN work_items w ON w.id = c.id GROUP BY c.root
     )
     SELECT w.id, w.project_id, r.closed_at, r.open
     FROM chain c JOIN work_items w ON w.id = c.id JOIN roots r ON r.root = c.root
     WHERE ($1::text IS NULL OR w.project_id = $1)
     ORDER BY r.closed_at, w.id`,
    [projectId ?? null, OPEN_STATUSES],
  );
  return rows;
}

async function settingsByProject(db: Queryable): Promise<Map<string, Required<RetentionSettings>>> {
  const { rows } = await db.query<{ id: string; profile: ProjectProfile }>('SELECT id, profile FROM projects');
  return new Map(rows.map((row) => [row.id, { ...DEFAULT_RETENTION, ...row.profile.retention }]));
}

/**
 * What is past its days, as of `now`. Reads the database and the disk; changes nothing. A folder under
 * the data directory that belongs to no item of the database is not listed: nobody can say whose it is.
 */
export async function retentionPlan(db: Queryable, dataDir: string, options: { now: Date; projectId?: string }): Promise<RetentionPlan> {
  const settings = await settingsByProject(db);
  const plan: RetentionPlan = { at: options.now, entries: [], kept: { open: 0, forever: 0, young: 0 } };
  for (const item of await itemsWithChains(db, options.projectId)) {
    const retention = settings.get(item.project_id) ?? DEFAULT_RETENTION;
    for (const { kind, folder, period } of KINDS) {
      const dir = path.join(dataDir, folder, item.id);
      if (!isInside(path.join(dataDir, folder), dir) || !fs.existsSync(dir) || isLink(dir) || !fs.statSync(dir).isDirectory()) continue;
      // The manifest of a package stays: it is what says which files there were, and their hashes.
      const { files, bytes } = measure(dir, kind === 'evidence' ? [MANIFEST] : []);
      if (files === 0 && kind === 'evidence') continue;
      const days = retention[period];
      if (item.open) plan.kept.open++;
      else if (days === 'forever') plan.kept.forever++;
      else if (options.now.getTime() - item.closed_at.getTime() < days * DAY_MS) plan.kept.young++;
      else plan.entries.push({ kind, projectId: item.project_id, itemId: item.id, path: dir, files, bytes, since: item.closed_at, days });
    }
  }

  // The log files of the workers belong to the machine, not to a project: the longest period any project asks for.
  if (!options.projectId) {
    const periods = [...settings.values()].map((entry) => entry.logsDays);
    const days = periods.includes('forever') ? 'forever' : Math.max(DEFAULT_RETENTION.logsDays as number, ...(periods as number[]));
    const logs = path.join(dataDir, WORKER_LOGS);
    if (days !== 'forever' && fs.existsSync(logs)) {
      for (const entry of fs.readdirSync(logs, { withFileTypes: true })) {
        const file = path.join(logs, entry.name);
        if (!entry.isFile() || !entry.name.endsWith('.log') || isLink(file)) continue;
        const stat = fs.statSync(file);
        if (options.now.getTime() - stat.mtimeMs >= days * DAY_MS) plan.entries.push({ kind: 'worker-log', projectId: null, itemId: null, path: file, files: 1, bytes: stat.size, since: stat.mtime, days });
      }
    }
  }
  return plan;
}

export interface RetentionOutcome {
  plan: RetentionPlan;
  removed: RetentionEntry[];
  failed: Array<{ entry: RetentionEntry; error: string }>;
}

/**
 * Removes what the plan lists, computed again at this moment, in the name of the person who asked.
 * One event per item says what went and when; the files of an evidence package keep their rows, marked
 * as removed. What cannot be removed (a file another program holds) is reported and stays in the plan.
 */
export async function applyRetention(db: Pool, dataDir: string, options: { now: Date; projectId?: string; actor: Actor }): Promise<RetentionOutcome> {
  const plan = await retentionPlan(db, dataDir, options);
  const outcome: RetentionOutcome = { plan, removed: [], failed: [] };
  for (const entry of plan.entries) {
    const folder = entry.kind === 'worker-log' ? WORKER_LOGS : KINDS.find((known) => known.kind === entry.kind)!.folder;
    try {
      if (!isInside(path.join(dataDir, folder), entry.path)) throw new Error('it is not inside the data directory of the harness');
      if (entry.kind === 'worker-log') unlink(entry.path);
      else removeTree(entry.path, entry.kind === 'evidence' ? [MANIFEST] : []);
    } catch (error) {
      outcome.failed.push({ entry, error: (error as Error).message });
    }
    // Whatever went is written down, even when the folder could not be emptied whole.
    const gone = await tx(db, async (client) => {
      let marked = 0;
      if (entry.kind === 'evidence') {
        const { rows } = await client.query<{ id: string; path: string }>("SELECT id, path FROM artifacts WHERE work_item_id = $1 AND kind <> 'manifest' AND removed_at IS NULL", [entry.itemId]);
        const missing = rows.filter((row) => !fs.existsSync(row.path)).map((row) => row.id);
        if (missing.length > 0) await client.query('UPDATE artifacts SET removed_at = $2 WHERE id = ANY($1::bigint[])', [missing, options.now]);
        marked = missing.length;
      }
      const emptied = !fs.existsSync(entry.path) || (entry.kind === 'evidence' && measure(entry.path, [MANIFEST]).files === 0);
      if (emptied || marked > 0) {
        emit(client, {
          type: 'retention.removed',
          actor: options.actor,
          occurredAt: options.now,
          projectId: entry.projectId,
          workItemId: entry.itemId,
          payload: { kind: entry.kind, files: entry.files, bytes: entry.bytes, days: entry.days, since: entry.since.toISOString(), complete: emptied, ...(entry.kind === 'worker-log' ? { file: path.basename(entry.path) } : {}) },
        });
      }
      return emptied;
    });
    if (gone) outcome.removed.push(entry);
  }
  return outcome;
}

/** How much a plan would free, by kind. */
export function planTotals(entries: RetentionEntry[]): Array<{ kind: RetainedKind; items: number; files: number; bytes: number }> {
  const totals = new Map<RetainedKind, { kind: RetainedKind; items: number; files: number; bytes: number }>();
  for (const entry of entries) {
    const total = totals.get(entry.kind) ?? { kind: entry.kind, items: 0, files: 0, bytes: 0 };
    totals.set(entry.kind, { kind: entry.kind, items: total.items + 1, files: total.files + entry.files, bytes: total.bytes + entry.bytes });
  }
  return [...totals.values()];
}

export const megabytes = (bytes: number): string => `${(bytes / (1024 * 1024)).toFixed(1)} MB`;

/** When the files of an item's evidence package were removed by retention; null when they were not. */
export async function evidenceRemoval(db: Queryable, itemId: string): Promise<{ removedAt: Date; files: number; remaining: number } | null> {
  const { rows } = await db.query<{ removed_at: Date | null; files: number; remaining: number }>(
    "SELECT max(removed_at) AS removed_at, count(removed_at)::int AS files, (count(*) - count(removed_at))::int AS remaining FROM artifacts WHERE work_item_id = $1 AND kind <> 'manifest'",
    [itemId],
  );
  return rows[0]?.removed_at ? { removedAt: rows[0].removed_at, files: rows[0].files, remaining: rows[0].remaining } : null;
}

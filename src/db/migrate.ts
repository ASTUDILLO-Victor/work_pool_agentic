import crypto from 'node:crypto';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';
import type { Pool } from './pool.ts';

const MIGRATIONS_DIR = fileURLToPath(new URL('./migrations/', import.meta.url));
// Serializes concurrent migration runs (two CLIs, or tests starting together).
const MIGRATION_LOCK_KEY = 727_001;

export interface Migration {
  id: string;
  sql: string;
  checksum: string;
}

export function listMigrations(): Migration[] {
  return fs
    .readdirSync(MIGRATIONS_DIR)
    .filter((name) => name.endsWith('.sql'))
    .sort()
    .map((name) => {
      const sql = fs.readFileSync(`${MIGRATIONS_DIR}${name}`, 'utf8').replace(/\r\n/g, '\n');
      return { id: name, sql, checksum: crypto.createHash('sha256').update(sql).digest('hex') };
    });
}

async function appliedChecksums(pool: Pool): Promise<Map<string, string>> {
  const exists = await pool.query<{ found: boolean }>("SELECT to_regclass('schema_migrations') IS NOT NULL AS found");
  if (!exists.rows[0]?.found) return new Map();
  const { rows } = await pool.query<{ id: string; checksum: string }>('SELECT id, checksum FROM schema_migrations');
  return new Map(rows.map((row) => [row.id, row.checksum]));
}

export async function pendingMigrations(pool: Pool): Promise<string[]> {
  const applied = await appliedChecksums(pool);
  return listMigrations()
    .filter((migration) => !applied.has(migration.id))
    .map((migration) => migration.id);
}

/**
 * Refuses to work on a database that is behind the code, with the command that fixes it. Without
 * this, a newer harness fails in the middle of an item, at the first table it expects and does not find.
 */
export async function requireCurrentSchema(pool: Pool): Promise<void> {
  const pending = await pendingMigrations(pool);
  if (pending.length > 0) throw new Error(`The database is behind this version of the harness (pending: ${pending.join(', ')}). Bring it up to date first: npm run harness -- db migrate`);
}

/** Applies pending migrations in order, each in its own transaction. Returns the ids applied. */
export async function migrate(pool: Pool): Promise<string[]> {
  const client = await pool.connect();
  try {
    await client.query('SELECT pg_advisory_lock($1)', [MIGRATION_LOCK_KEY]);
    await client.query(
      'CREATE TABLE IF NOT EXISTS schema_migrations (id text PRIMARY KEY, checksum text NOT NULL, applied_at timestamptz NOT NULL DEFAULT now())',
    );
    const { rows } = await client.query<{ id: string; checksum: string }>('SELECT id, checksum FROM schema_migrations');
    const applied = new Map(rows.map((row) => [row.id, row.checksum]));

    const done: string[] = [];
    for (const migration of listMigrations()) {
      const previous = applied.get(migration.id);
      if (previous !== undefined) {
        if (previous !== migration.checksum) throw new Error(`Migration ${migration.id} was edited after it was applied.`);
        continue;
      }
      await client.query('BEGIN');
      try {
        await client.query(migration.sql);
        await client.query('INSERT INTO schema_migrations (id, checksum) VALUES ($1, $2)', [migration.id, migration.checksum]);
        await client.query('COMMIT');
      } catch (error) {
        await client.query('ROLLBACK');
        throw error;
      }
      done.push(migration.id);
    }
    return done;
  } finally {
    await client.query('SELECT pg_advisory_unlock($1)', [MIGRATION_LOCK_KEY]).catch(() => undefined);
    client.release();
  }
}

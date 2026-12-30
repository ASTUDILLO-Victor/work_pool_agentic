// Tests run against a real PostgreSQL: the database harness_test on the same local server.
import { databaseUrlFor, loadConfig } from '../../src/config.ts';
import { migrate } from '../../src/db/migrate.ts';
import { createPool, type Pool } from '../../src/db/pool.ts';
import type { WorkItemEnvelope } from '../../src/queue.ts';

export const TEST_DATABASE = 'harness_test';

export function testDatabaseUrl(): string {
  return databaseUrlFor(loadConfig(), TEST_DATABASE);
}

export async function openTestPool(max = 30): Promise<Pool> {
  const config = loadConfig();
  const admin = createPool(config.databaseUrl, 1);
  try {
    await admin.query(`CREATE DATABASE ${TEST_DATABASE}`);
  } catch (error) {
    // 42P04: the database already exists.
    if ((error as { code?: string }).code !== '42P04') {
      throw new Error(`Cannot reach PostgreSQL (${(error as Error).message}). Run: npm run harness -- db up`);
    }
  } finally {
    await admin.end();
  }
  const pool = createPool(testDatabaseUrl(), max);
  await migrate(pool);
  return pool;
}

export async function resetTables(pool: Pool): Promise<void> {
  await pool.query(
    'TRUNCATE approvals, artifacts, qa_test_runs, qa_deployments, qa_test_data_namespaces, stage_timings, intake_events, events, runs, leases, work_items, resources, projects, workers, notifier_cursor RESTART IDENTITY CASCADE',
  );
}

export function envelope(id: string, overrides: Partial<WorkItemEnvelope> = {}): WorkItemEnvelope {
  return {
    id,
    type: 'dev',
    pool: 'dev',
    project_id: 'demo',
    risk: 'R1',
    priority: 'P1',
    idempotency_key: `demo:dev:${id}`,
    goal: `Test item ${id}`,
    inputs: [{ kind: 'commit', repo: 'demo', sha: 'abc123' }],
    scope: { allow: ['src/**'] },
    requires: ['git'],
    deliverable: { kind: 'patch' },
    budget: { minutes_max: 10, on_exceed: 'return_partial' },
    checks: [{ command: 'node', args: ['--test'] }],
    ...overrides,
  };
}

export const T0 = new Date('2026-12-09T12:00:00Z');

export function at(seconds: number): Date {
  return new Date(T0.getTime() + seconds * 1000);
}

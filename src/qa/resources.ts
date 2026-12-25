// Shared QA environments as resources with their own state machine (QA.txt section 3.1).
// The resource state is separate from the work item status and from the QA verdict.
import type { Queryable } from '../db/pool.ts';
import { emit, SYSTEM, tx, type Actor } from '../events.ts';
import { requireProject, upsertProject } from '../projects.ts';

export const RESOURCE_STATUSES = [
  'AVAILABLE', 'RESERVED', 'DEPLOYING', 'VERIFYING', 'READY', 'TESTING',
  'COLLECTING', 'RESTORING', 'RELEASING', 'QUARANTINED', 'UNAVAILABLE',
] as const;
export type ResourceStatus = (typeof RESOURCE_STATUSES)[number];

export interface Resource {
  id: string;
  projectId: string;
  status: ResourceStatus;
  url: string;
  baselineSha: string | null;
  deployedSha: string | null;
}

interface ResourceRow {
  id: string;
  project_id: string;
  status: ResourceStatus;
  url: string;
  baseline_sha: string | null;
  deployed_sha: string | null;
}

const toResource = (row: ResourceRow): Resource => ({
  id: row.id,
  projectId: row.project_id,
  status: row.status,
  url: row.url,
  baselineSha: row.baseline_sha,
  deployedSha: row.deployed_sha,
});

export async function upsertResource(db: Queryable, resource: Omit<Resource, 'status' | 'deployedSha'>, now: Date, actor: Actor = SYSTEM): Promise<void> {
  await tx(db, async (client) => {
    await client.query(
      `INSERT INTO resources (id, project_id, status, url, baseline_sha, deployed_sha, updated_at)
       VALUES ($1, $2, 'AVAILABLE', $3, $4, NULL, $5)
       ON CONFLICT (id) DO UPDATE SET url = EXCLUDED.url, baseline_sha = EXCLUDED.baseline_sha, updated_at = EXCLUDED.updated_at`,
      [resource.id, resource.projectId, resource.url, resource.baselineSha, now],
    );
    emit(client, { type: 'resource.registered', actor, occurredAt: now, projectId: resource.projectId, resourceId: resource.id, payload: { url: resource.url, baselineSha: resource.baselineSha } });
  });
}

/**
 * After a person merges into the default branch, the QA environment must restore to the new head, not
 * the old one. Refused unless the environment is idle: a QA item in progress restores to the baseline
 * it started with. Returns the previous and the new baseline.
 */
export async function refreshBaseline(db: Queryable, resourceId: string, headSha: string, now: Date, actor: Actor = SYSTEM): Promise<{ from: string | null; to: string }> {
  const resource = await getResource(db, resourceId);
  if (!resource) throw new Error(`Resource ${resourceId} does not exist.`);
  if (resource.status !== 'AVAILABLE') throw new Error(`Resource ${resourceId} is ${resource.status}; refresh it when it is AVAILABLE.`);
  if (resource.baselineSha !== headSha) await upsertResource(db, { id: resource.id, projectId: resource.projectId, url: resource.url, baselineSha: headSha }, now, actor);
  return { from: resource.baselineSha, to: headSha };
}

/** Windows hands these out as ephemeral ports and may reserve blocks of them (winnat): a QA port should not live there. */
export const WINDOWS_DYNAMIC_PORTS = { first: 49152, last: 65535 } as const;

/**
 * Moves a QA environment the harness deploys to another host port (WP-ADR-039): the profile's port and
 * the resource's URL change together, and the next deployment publishes the new one. Refused while the
 * environment is in use, for one a person deploys (its URL is theirs), and for a port Windows may reserve.
 */
export async function changeEnvironmentPort(db: Queryable, resourceId: string, port: number, now: Date, actor: Actor = SYSTEM): Promise<{ from: number | null; to: number; url: string }> {
  if (!Number.isInteger(port) || port < 1024 || port > 65535) throw new Error(`${port} is not a port the harness can publish (1024 to 65535).`);
  if (port >= WINDOWS_DYNAMIC_PORTS.first) throw new Error(`${port} is inside the Windows dynamic range (${WINDOWS_DYNAMIC_PORTS.first}–${WINDOWS_DYNAMIC_PORTS.last}), where Windows may reserve it after a reboot: pick one below ${WINDOWS_DYNAMIC_PORTS.first}.`);
  return tx(db, async (client) => {
    await client.query('SELECT 1 FROM resources WHERE id = $1 FOR UPDATE', [resourceId]);
    const resource = await getResource(client, resourceId);
    if (!resource) throw new Error(`Resource ${resourceId} does not exist.`);
    if (resource.status !== 'AVAILABLE' && resource.status !== 'QUARANTINED') throw new Error(`${resourceId} is ${resource.status}: move it when it is not in use.`);
    const open = await client.query("SELECT 1 FROM leases WHERE kind = 'resource' AND target_id = $1 AND status IN ('active', 'expired')", [resourceId]);
    if (open.rowCount) throw new Error(`${resourceId} has an open lease: move it when it is not in use.`);
    const project = await requireProject(client, resource.projectId);
    const environment = project.profile.qa?.environment;
    if (!environment || environment.resourceId !== resourceId) throw new Error(`${resourceId} is not the QA environment of project ${project.id}.`);
    if (environment.manual || environment.port === undefined) throw new Error(`${resourceId} is not deployed by the harness, so it has no port of its own to move.`);
    const url = new URL(resource.url);
    url.port = String(port);
    const next = url.toString().replace(/\/$/, '');
    await upsertProject(client, project.id, { ...project.profile, qa: { ...project.profile.qa!, environment: { ...environment, port } } }, now, actor);
    await client.query('UPDATE resources SET url = $2, updated_at = $3 WHERE id = $1', [resourceId, next, now]);
    emit(client, { type: 'resource.port_changed', actor, occurredAt: now, projectId: project.id, resourceId, payload: { from: environment.port, to: port, url: next } });
    return { from: environment.port, to: port, url: next };
  });
}

export async function getResource(db: Queryable, id: string): Promise<Resource | null> {
  const { rows } = await db.query<ResourceRow>('SELECT * FROM resources WHERE id = $1', [id]);
  return rows[0] ? toResource(rows[0]) : null;
}

export async function setResourceStatus(
  db: Queryable,
  id: string,
  status: ResourceStatus,
  now: Date,
  actor: Actor = SYSTEM,
  changes: { deployedSha?: string | null; baselineSha?: string; note?: string; workItemId?: string } = {},
): Promise<Resource> {
  return tx(db, async (client) => {
    const { rows } = await client.query<ResourceRow>(
      `UPDATE resources SET status = $2, updated_at = $3,
         deployed_sha = CASE WHEN $4::boolean THEN $5 ELSE deployed_sha END,
         baseline_sha = coalesce($6, baseline_sha)
       WHERE id = $1 RETURNING *`,
      [id, status, now, changes.deployedSha !== undefined, changes.deployedSha ?? null, changes.baselineSha ?? null],
    );
    if (!rows[0]) throw new Error(`Resource ${id} does not exist.`);
    const resource = toResource(rows[0]);
    emit(client, {
      type: 'resource.status',
      actor,
      occurredAt: now,
      projectId: resource.projectId,
      resourceId: id,
      workItemId: changes.workItemId ?? null,
      payload: { status, deployedSha: resource.deployedSha, note: changes.note ?? null },
    });
    return resource;
  });
}

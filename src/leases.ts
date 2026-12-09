// Leases over work items and resources, with fencing tokens (WORK-POOL-AGENT.md section 6).
// Every function takes `now` explicitly, so the rules can be tested without waiting. Every state
// change emits its event in the same transaction (src/events.ts).
import type { Queryable } from './db/pool.ts';
import { emit, SYSTEM, tx, type Actor } from './events.ts';

export type LeaseKind = 'work' | 'resource';
export type HolderKind = 'worker' | 'human' | 'adapter';
export type LeaseStatus = 'active' | 'released' | 'expired' | 'revoked';

export interface Holder {
  kind: HolderKind;
  id: string;
}

export interface Lease {
  leaseId: number;
  kind: LeaseKind;
  targetId: string;
  ownerItemId: string | null;
  holder: Holder;
  fencingToken: number;
  status: LeaseStatus;
  acquiredAt: Date;
  heartbeatAt: Date | null;
  expiresAt: Date | null;
  maxUntil: Date | null;
  overdue: boolean;
  endedAt: Date | null;
  endReason: string | null;
}

/** How long the lease lives: by heartbeat (worker, adapter) or until a deadline (human). */
export type LeaseTerm = { ttlSeconds: number } | { maxUntil: Date };

export interface AcquireOptions {
  kind: LeaseKind;
  targetId: string;
  ownerItemId?: string | null;
  holder: Holder;
  term: LeaseTerm;
  now: Date;
  actor?: Actor;
}

export class StaleFencingTokenError extends Error {
  override name = 'StaleFencingTokenError';
  constructor(what: string, token: number) {
    super(`Fencing token ${token} does not hold an active lease on ${what}.`);
  }
}

export class LeaseStateError extends Error {
  override name = 'LeaseStateError';
}

interface LeaseRow {
  lease_id: number;
  kind: LeaseKind;
  target_id: string;
  owner_item_id: string | null;
  holder_kind: HolderKind;
  holder_id: string;
  fencing_token: number;
  status: LeaseStatus;
  acquired_at: Date;
  heartbeat_at: Date | null;
  expires_at: Date | null;
  max_until: Date | null;
  overdue: boolean;
  ended_at: Date | null;
  end_reason: string | null;
}

export function toLease(row: LeaseRow): Lease {
  return {
    leaseId: row.lease_id,
    kind: row.kind,
    targetId: row.target_id,
    ownerItemId: row.owner_item_id,
    holder: { kind: row.holder_kind, id: row.holder_id },
    fencingToken: row.fencing_token,
    status: row.status,
    acquiredAt: row.acquired_at,
    heartbeatAt: row.heartbeat_at,
    expiresAt: row.expires_at,
    maxUntil: row.max_until,
    overdue: row.overdue,
    endedAt: row.ended_at,
    endReason: row.end_reason,
  };
}

function termColumns(holder: Holder, term: LeaseTerm, now: Date) {
  if (holder.kind === 'human') {
    if (!('maxUntil' in term)) throw new LeaseStateError('A lease held by a person needs a deadline (maxUntil), not a heartbeat.');
    return { heartbeatAt: null, expiresAt: null, maxUntil: term.maxUntil };
  }
  if (!('ttlSeconds' in term)) throw new LeaseStateError('A lease held by a worker or adapter needs a heartbeat TTL (ttlSeconds).');
  return { heartbeatAt: now, expiresAt: addSeconds(now, term.ttlSeconds), maxUntil: null };
}

export function addSeconds(date: Date, seconds: number): Date {
  return new Date(date.getTime() + seconds * 1000);
}

function leaseEvent(type: string, lease: Lease, actor: Actor, now: Date, payload: Record<string, unknown> = {}) {
  return {
    type,
    actor,
    occurredAt: now,
    workItemId: lease.ownerItemId,
    leaseId: lease.leaseId,
    resourceId: lease.kind === 'resource' ? lease.targetId : null,
    payload: { kind: lease.kind, target: lease.targetId, holder: lease.holder, fencingToken: lease.fencingToken, ...payload },
  };
}

/**
 * Takes a new lease on a target. Returns null when the target already has an open lease
 * (active, or expired and not yet recovered). Safe under concurrency: the partial unique index
 * decides, and ON CONFLICT turns the loser into "no row" instead of an aborted transaction.
 */
export async function acquireLease(db: Queryable, options: AcquireOptions): Promise<Lease | null> {
  const term = termColumns(options.holder, options.term, options.now);
  return tx(db, async (client) => {
    const { rows } = await client.query<LeaseRow>(
      `INSERT INTO leases (kind, target_id, owner_item_id, holder_kind, holder_id, fencing_token, status,
                           acquired_at, heartbeat_at, expires_at, max_until)
       VALUES ($1, $2, $3, $4, $5, nextval('fencing_token_seq'), 'active', $6, $7, $8, $9)
       ON CONFLICT (kind, target_id) WHERE status IN ('active', 'expired') DO NOTHING
       RETURNING *`,
      [
        options.kind,
        options.targetId,
        options.ownerItemId ?? null,
        options.holder.kind,
        options.holder.id,
        options.now,
        term.heartbeatAt,
        term.expiresAt,
        term.maxUntil,
      ],
    );
    if (!rows[0]) return null;
    const lease = toLease(rows[0]);
    emit(client, leaseEvent('lease.acquired', lease, options.actor ?? SYSTEM, options.now, { expiresAt: lease.expiresAt?.toISOString() ?? null, maxUntil: lease.maxUntil?.toISOString() ?? null }));
    return lease;
  });
}

export async function activeLease(db: Queryable, kind: LeaseKind, targetId: string): Promise<Lease | null> {
  const { rows } = await db.query<LeaseRow>(
    "SELECT * FROM leases WHERE kind = $1 AND target_id = $2 AND status IN ('active', 'expired')",
    [kind, targetId],
  );
  return rows[0] ? toLease(rows[0]) : null;
}

/** Throws unless `token` is the fencing token of the active lease on the target. */
export async function assertFence(db: Queryable, kind: LeaseKind, targetId: string, token: number): Promise<void> {
  const { rowCount } = await db.query(
    "SELECT 1 FROM leases WHERE kind = $1 AND target_id = $2 AND status = 'active' AND fencing_token = $3",
    [kind, targetId, token],
  );
  if (!rowCount) throw new StaleFencingTokenError(`${kind}:${targetId}`, token);
}

/**
 * Extends a worker or adapter lease. A heartbeat that arrives after the lease deadline is
 * rejected even if no sweep has run yet: the holder has lost the lease and must stop.
 * Heartbeats are not events: they would flood the ledger without telling anything new.
 */
export async function heartbeat(db: Queryable, leaseId: number, token: number, ttlSeconds: number, now: Date): Promise<Lease> {
  const { rows } = await db.query<LeaseRow>(
    `UPDATE leases SET heartbeat_at = $3, expires_at = $4
     WHERE lease_id = $1 AND fencing_token = $2 AND status = 'active' AND holder_kind <> 'human' AND expires_at > $3
     RETURNING *`,
    [leaseId, token, now, addSeconds(now, ttlSeconds)],
  );
  if (!rows[0]) throw new StaleFencingTokenError(`lease ${leaseId}`, token);
  return toLease(rows[0]);
}

export async function releaseLease(db: Queryable, leaseId: number, token: number, now: Date, reason = 'released', actor: Actor = SYSTEM): Promise<Lease> {
  return tx(db, async (client) => {
    const { rows } = await client.query<LeaseRow>(
      `UPDATE leases SET status = 'released', ended_at = $3, end_reason = $4
       WHERE lease_id = $1 AND fencing_token = $2 AND status = 'active'
       RETURNING *`,
      [leaseId, token, now, reason],
    );
    if (!rows[0]) throw new StaleFencingTokenError(`lease ${leaseId}`, token);
    const lease = toLease(rows[0]);
    emit(client, leaseEvent('lease.released', lease, actor, now, { reason }));
    return lease;
  });
}

/**
 * Hands the target to another holder (for example, operator to QA worker). The new lease gets a
 * new, larger fencing token, so any later command carrying the old token is rejected.
 */
export async function transferLease(
  db: Queryable,
  leaseId: number,
  token: number,
  to: { holder: Holder; term: LeaseTerm },
  now: Date,
  actor: Actor = SYSTEM,
): Promise<Lease> {
  return tx(db, async (client) => {
    const current = await client.query<LeaseRow>(
      "SELECT * FROM leases WHERE lease_id = $1 AND fencing_token = $2 AND status = 'active' FOR UPDATE",
      [leaseId, token],
    );
    const row = current.rows[0];
    if (!row) throw new StaleFencingTokenError(`lease ${leaseId}`, token);
    const reason = `transferred to ${to.holder.kind}:${to.holder.id}`;
    await client.query("UPDATE leases SET status = 'released', ended_at = $2, end_reason = $3 WHERE lease_id = $1", [leaseId, now, reason]);
    const next = await acquireLease(client, {
      kind: row.kind,
      targetId: row.target_id,
      ownerItemId: row.owner_item_id,
      holder: to.holder,
      term: to.term,
      now,
      actor,
    });
    if (!next) throw new LeaseStateError(`Could not take over ${row.kind}:${row.target_id} during the transfer.`);
    emit(client, leaseEvent('lease.transferred', toLease(row), actor, now, { to: to.holder, newLeaseId: next.leaseId, newFencingToken: next.fencingToken }));
    return next;
  });
}

/**
 * Sweep. Worker and adapter leases past their deadline become `expired` and keep blocking the
 * target. Human leases never expire on their own: past `max_until` they are only flagged overdue.
 */
export async function expireLeases(db: Queryable, now: Date, actor: Actor = SYSTEM): Promise<{ expired: Lease[]; overdue: Lease[] }> {
  return tx(db, async (client) => {
    const expired = await client.query<LeaseRow>(
      `UPDATE leases SET status = 'expired', ended_at = $1, end_reason = 'heartbeat timeout'
       WHERE status = 'active' AND holder_kind <> 'human' AND expires_at <= $1
       RETURNING *`,
      [now],
    );
    const overdue = await client.query<LeaseRow>(
      `UPDATE leases SET overdue = true
       WHERE status = 'active' AND holder_kind = 'human' AND max_until <= $1 AND NOT overdue
       RETURNING *`,
      [now],
    );
    const result = { expired: expired.rows.map(toLease), overdue: overdue.rows.map(toLease) };
    for (const lease of result.expired) emit(client, leaseEvent('lease.expired', lease, actor, now));
    for (const lease of result.overdue) emit(client, leaseEvent('lease.overdue', lease, actor, now));
    return result;
  });
}

/**
 * Expires right away every active lease of one holder. Only for a holder known to be dead, such as
 * the previous instance of a worker whose single-instance lock the caller now holds.
 */
export async function expireLeasesOfHolder(db: Queryable, holderId: string, now: Date, actor: Actor = SYSTEM): Promise<Lease[]> {
  return tx(db, async (client) => {
    const { rows } = await client.query<LeaseRow>(
      `UPDATE leases SET status = 'expired', ended_at = $2, end_reason = 'holder restarted'
       WHERE status = 'active' AND holder_kind <> 'human' AND holder_id = $1
       RETURNING *`,
      [holderId, now],
    );
    const leases = rows.map(toLease);
    for (const lease of leases) emit(client, leaseEvent('lease.expired', lease, actor, now, { reason: 'holder restarted' }));
    return leases;
  });
}

/**
 * Closes an expired lease after someone checked that its holder is gone and the target is clean,
 * which frees the target for a new lease. Without this call the target stays blocked.
 */
export async function recoverLease(db: Queryable, leaseId: number, note: string, now: Date, actor: Actor = SYSTEM): Promise<Lease> {
  return tx(db, async (client) => {
    const { rows } = await client.query<LeaseRow>(
      `UPDATE leases SET status = 'revoked', end_reason = concat_ws('; ', end_reason, $2::text), ended_at = coalesce(ended_at, $3)
       WHERE lease_id = $1 AND status = 'expired'
       RETURNING *`,
      [leaseId, `recovered: ${note}`, now],
    );
    if (!rows[0]) throw new LeaseStateError(`Lease ${leaseId} is not expired; only an expired lease can be recovered.`);
    const lease = toLease(rows[0]);
    emit(client, leaseEvent('lease.recovered', lease, actor, now, { note }));
    return lease;
  });
}

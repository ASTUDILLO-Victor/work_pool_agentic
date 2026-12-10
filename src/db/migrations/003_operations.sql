-- Continuous operation (WP-ADR-026) and notifications (WP-ADR-027).

-- One row per worker id: whether it is alive, what it is doing and whether it was asked to stop.
CREATE TABLE workers (
  worker_id         text PRIMARY KEY,
  host              text NOT NULL,
  pid               integer NOT NULL,
  started_at        timestamptz NOT NULL,
  last_seen_at      timestamptz NOT NULL,
  current_item      text,
  processed         integer NOT NULL DEFAULT 0,
  stop_requested_at timestamptz,
  stopped_at        timestamptz
);

-- How far each notifier has read the event ledger. In the database, so it travels with a backup.
CREATE TABLE notifier_cursor (
  id         text PRIMARY KEY,
  last_seq   bigint NOT NULL,
  updated_at timestamptz NOT NULL
);

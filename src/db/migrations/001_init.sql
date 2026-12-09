-- Spike 0 schema: work items, leases and runs (WORK-POOL-AGENT.md sections 3, 6 and 12).

CREATE TABLE work_items (
  id              text PRIMARY KEY,
  type            text NOT NULL CHECK (type IN ('spec', 'dev', 'review', 'qa', 'deploy_request', 'approval', 'rework', 'maintenance')),
  pool            text NOT NULL,
  project_id      text NOT NULL,
  risk            text NOT NULL CHECK (risk IN ('R0', 'R1', 'R2', 'R3')),
  priority        smallint NOT NULL DEFAULT 1 CHECK (priority BETWEEN 0 AND 3),
  status          text NOT NULL DEFAULT 'queued' CHECK (status IN (
                    'queued', 'leased', 'running', 'waiting_dependency', 'awaiting_approval', 'blocked',
                    'retry_scheduled', 'completed', 'failed', 'cancelled', 'superseded', 'dead_letter')),
  verdict         text CHECK (verdict IN ('PASSED', 'PASSED_WITH_WARNINGS', 'FAILED', 'BLOCKED', 'INFRA_FAILURE', 'NEEDS_REVIEW')),
  requires        text[] NOT NULL DEFAULT '{}',
  idempotency_key text NOT NULL UNIQUE,
  envelope        jsonb NOT NULL,
  attempts        integer NOT NULL DEFAULT 0,
  created_at      timestamptz NOT NULL,
  updated_at      timestamptz NOT NULL
);

CREATE INDEX work_items_queued ON work_items (pool, priority, created_at) WHERE status = 'queued';

-- One global sequence: tokens only ever grow, so they also grow per target.
CREATE SEQUENCE fencing_token_seq;

CREATE TABLE leases (
  lease_id      bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  kind          text NOT NULL CHECK (kind IN ('work', 'resource')),
  target_id     text NOT NULL,
  owner_item_id text REFERENCES work_items (id),
  holder_kind   text NOT NULL CHECK (holder_kind IN ('worker', 'human', 'adapter')),
  holder_id     text NOT NULL,
  fencing_token bigint NOT NULL UNIQUE,
  status        text NOT NULL CHECK (status IN ('active', 'released', 'expired', 'revoked')),
  acquired_at   timestamptz NOT NULL,
  heartbeat_at  timestamptz,
  expires_at    timestamptz,
  max_until     timestamptz,
  overdue       boolean NOT NULL DEFAULT false,
  ended_at      timestamptz,
  end_reason    text,
  -- A worker or adapter lease lives by heartbeat; a human lease has a deadline instead (section 6.3).
  CHECK (holder_kind = 'human' OR expires_at IS NOT NULL),
  CHECK (holder_kind <> 'human' OR (max_until IS NOT NULL AND expires_at IS NULL))
);

-- At most one open lease per target. An expired lease still blocks the target until someone
-- recovers it: it is never handed to the next holder blindly (section 6.3).
CREATE UNIQUE INDEX leases_one_open_per_target ON leases (kind, target_id) WHERE status IN ('active', 'expired');

CREATE TABLE runs (
  run_id                text PRIMARY KEY,
  work_item_id          text NOT NULL REFERENCES work_items (id),
  lease_id              bigint NOT NULL REFERENCES leases (lease_id),
  fencing_token         bigint NOT NULL,
  provider              text NOT NULL,
  model_alias           text NOT NULL,
  model_ids             text[] NOT NULL DEFAULT '{}',
  effort                text NOT NULL,
  variant               text NOT NULL,
  status                text NOT NULL,
  exit_code             integer,
  started_at            timestamptz NOT NULL,
  finished_at           timestamptz NOT NULL,
  duration_ms           integer NOT NULL,
  provider_duration_ms  integer,
  num_turns             integer,
  cost_usd              double precision,
  input_tokens          integer,
  output_tokens         integer,
  cache_read_tokens     integer,
  cache_creation_tokens integer,
  permission_denials    jsonb NOT NULL DEFAULT '[]',
  envelope              jsonb,
  envelope_source       text NOT NULL,
  envelope_errors       text[] NOT NULL DEFAULT '{}',
  raw_path              text NOT NULL,
  notes                 jsonb NOT NULL DEFAULT '{}'
);

CREATE INDEX runs_by_item ON runs (work_item_id);

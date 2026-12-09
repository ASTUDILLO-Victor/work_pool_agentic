-- Minimal skeleton: projects, resources, chained events, QA records, artifacts and approvals
-- (WORK-POOL-AGENT.md sections 11 and 12).

CREATE TABLE projects (
  id         text PRIMARY KEY,
  profile    jsonb NOT NULL,
  created_at timestamptz NOT NULL,
  updated_at timestamptz NOT NULL
);

-- A resource is something that does not admit concurrent use, such as a QA environment.
CREATE TABLE resources (
  id           text PRIMARY KEY,
  project_id   text NOT NULL REFERENCES projects (id),
  status       text NOT NULL CHECK (status IN (
                 'AVAILABLE', 'RESERVED', 'DEPLOYING', 'VERIFYING', 'READY', 'TESTING',
                 'COLLECTING', 'RESTORING', 'RELEASING', 'QUARANTINED', 'UNAVAILABLE')),
  url          text NOT NULL,
  baseline_sha text,
  deployed_sha text,
  updated_at   timestamptz NOT NULL
);

ALTER TABLE work_items
  ADD COLUMN parent_id   text REFERENCES work_items (id),
  ADD COLUMN resource_id text REFERENCES resources (id),
  ADD COLUMN branch      text;

CREATE INDEX work_items_parent ON work_items (parent_id);

-- Append-only, hash-chained ledger. hash = sha256(prev_hash || canonical JSON of the event).
CREATE TABLE events (
  seq          bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  event_id     uuid NOT NULL UNIQUE,
  type         text NOT NULL,
  occurred_at  timestamptz NOT NULL,
  project_id   text,
  work_item_id text,
  run_id       text,
  lease_id     bigint,
  resource_id  text,
  actor_kind   text NOT NULL CHECK (actor_kind IN ('agent', 'human', 'system')),
  actor_id     text NOT NULL,
  payload      jsonb NOT NULL,
  prev_hash    text NOT NULL,
  hash         text NOT NULL UNIQUE
);

CREATE INDEX events_by_item ON events (work_item_id);

CREATE TABLE qa_deployments (
  id                 bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  work_item_id       text NOT NULL REFERENCES work_items (id),
  resource_id        text NOT NULL REFERENCES resources (id),
  purpose            text NOT NULL CHECK (purpose IN ('candidate', 'restore')),
  adapter            text NOT NULL,
  commit_sha         text NOT NULL,
  verification_level text NOT NULL CHECK (verification_level IN ('MACHINE_VERIFIED', 'ARTIFACT_VERIFIED', 'OPERATOR_ATTESTED', 'UNVERIFIED')),
  ok                 boolean NOT NULL,
  started_at         timestamptz NOT NULL,
  finished_at        timestamptz NOT NULL,
  details            jsonb NOT NULL DEFAULT '{}'
);

CREATE TABLE qa_test_runs (
  id           bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  work_item_id text NOT NULL REFERENCES work_items (id),
  suite        text NOT NULL,
  suite_ref    text NOT NULL,
  exit_code    integer,
  total        integer NOT NULL,
  passed       integer NOT NULL,
  failed       integer NOT NULL,
  skipped      integer NOT NULL,
  started_at   timestamptz NOT NULL,
  finished_at  timestamptz NOT NULL,
  details      jsonb NOT NULL DEFAULT '{}'
);

CREATE TABLE artifacts (
  id           bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  work_item_id text NOT NULL REFERENCES work_items (id),
  run_id       text,
  kind         text NOT NULL,
  path         text NOT NULL,
  sha256       text NOT NULL,
  size_bytes   bigint NOT NULL,
  created_at   timestamptz NOT NULL
);

CREATE INDEX artifacts_by_item ON artifacts (work_item_id);

-- A decision is bound to the hash of what was approved; a later change makes it stale.
CREATE TABLE approvals (
  id           bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  work_item_id text NOT NULL REFERENCES work_items (id),
  decision     text NOT NULL CHECK (decision IN ('approved', 'rejected')),
  subject      jsonb NOT NULL,
  subject_hash text NOT NULL,
  decided_by   text NOT NULL,
  decided_at   timestamptz NOT NULL,
  note         text
);

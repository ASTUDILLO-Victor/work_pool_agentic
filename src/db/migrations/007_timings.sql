-- How long each stage of an item took (QA.txt 14.3; WP-ADR-049). One row per stage and attempt:
-- the wait in the queue, the deployment, the tests, the restore, the wait for a person's decision.
CREATE TABLE stage_timings (
  id           bigserial PRIMARY KEY,
  work_item_id text NOT NULL REFERENCES work_items (id),
  project_id   text NOT NULL,
  item_type    text NOT NULL,
  -- The queue class the item was working under, so the times of a hotfix are not averaged with a nightly run.
  queue_class  text,
  attempt      integer NOT NULL,
  stage        text NOT NULL,
  seconds      double precision NOT NULL CHECK (seconds >= 0),
  started_at   timestamptz NOT NULL,
  recorded_at  timestamptz NOT NULL
);

CREATE INDEX stage_timings_item ON stage_timings (work_item_id, id);
CREATE INDEX stage_timings_stage ON stage_timings (project_id, item_type, stage, recorded_at);

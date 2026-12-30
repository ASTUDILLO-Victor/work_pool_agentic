-- What a code host told the harness on its own (QA.txt 5.1 and v1.1 7.2; WP-ADR-053): one row per
-- event, by the id its sender gave it, so the same event delivered twice is one event. Only what the
-- harness acts on is kept: the payload itself, with the people it names, is not stored.
CREATE TABLE intake_events (
  id            bigserial PRIMARY KEY,
  project_id    text NOT NULL,
  provider      text NOT NULL,
  event_id      text NOT NULL,
  kind          text NOT NULL,
  action        text,
  merge_request integer,
  received_at   timestamptz NOT NULL,
  -- pending: taken in, not looked at yet; queued: it set work in motion; ignored: nothing to do;
  -- failed: the host or the repository could not be read, and it can be tried again.
  status        text NOT NULL CHECK (status IN ('pending', 'queued', 'ignored', 'failed')),
  outcome       text,
  work_item_id  text,
  processed_at  timestamptz,
  UNIQUE (project_id, provider, event_id)
);

CREATE INDEX intake_events_pending ON intake_events (status, id) WHERE status = 'pending';
CREATE INDEX intake_events_recent ON intake_events (project_id, id DESC);

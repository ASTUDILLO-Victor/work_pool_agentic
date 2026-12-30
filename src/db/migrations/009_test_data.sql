-- The data space of each QA run (QA.txt section 7; WP-ADR-055): the name under which a run creates
-- its test data, and what became of that data when the run ended. One row per run, so a person who
-- finds a leftover record in the application can tell which run made it.
CREATE TABLE qa_test_data_namespaces (
  id           text PRIMARY KEY,
  work_item_id text NOT NULL REFERENCES work_items (id),
  project_id   text NOT NULL REFERENCES projects (id),
  resource_id  text NOT NULL REFERENCES resources (id),
  attempt      integer NOT NULL,
  -- open: the run holds it; clean: the project's verification found nothing left; dirty: the cleanup
  -- or its verification failed, and the environment is quarantined; unverified: the project declares
  -- no verification, so the harness cannot say; written_off: a person released the environment on
  -- their word.
  status       text NOT NULL CHECK (status IN ('open', 'clean', 'dirty', 'unverified', 'written_off')),
  created_at   timestamptz NOT NULL,
  closed_at    timestamptz,
  details      jsonb NOT NULL DEFAULT '{}'
);

CREATE INDEX qa_test_data_namespaces_resource ON qa_test_data_namespaces (resource_id, status);
CREATE INDEX qa_test_data_namespaces_item ON qa_test_data_namespaces (work_item_id);

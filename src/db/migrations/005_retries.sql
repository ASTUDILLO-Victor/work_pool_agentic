-- Retries of infrastructure failures (WORK-POOL-AGENT.md section 5.3, WP-ADR-037): an item that failed
-- for a reason outside the change waits in retry_scheduled until retry_at, then goes back to the queue.
ALTER TABLE work_items ADD COLUMN retry_at timestamptz;

CREATE INDEX work_items_retry_due ON work_items (retry_at) WHERE status = 'retry_scheduled';

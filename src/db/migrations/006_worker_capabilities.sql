-- What each worker can do, as it detected it (WORK-POOL-AGENT.md section 5.1, WP-ADR-040): the
-- capabilities it claims items with, and the versions behind them.
ALTER TABLE workers
  ADD COLUMN capabilities text[] NOT NULL DEFAULT '{}',
  ADD COLUMN versions jsonb NOT NULL DEFAULT '{}';

-- Retention (QA.txt section 10; WP-ADR-058). When the files of an evidence package are removed, each
-- one keeps its row here, with its hash and its size, and the moment it was removed: what the
-- evidence was can still be told, and checked against a backup.
ALTER TABLE artifacts ADD COLUMN removed_at timestamptz;

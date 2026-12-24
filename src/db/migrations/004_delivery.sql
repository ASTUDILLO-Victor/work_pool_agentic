-- Delivery items (WP-ADR-032): an approved change of a project whose base branch mirrors a team's
-- branch is replayed onto that mirror, checked and tested again, and handed to the person who pushes it.
ALTER TABLE work_items DROP CONSTRAINT work_items_type_check;
ALTER TABLE work_items ADD CONSTRAINT work_items_type_check
  CHECK (type IN ('spec', 'dev', 'review', 'qa', 'deploy_request', 'approval', 'rework', 'maintenance', 'delivery'));

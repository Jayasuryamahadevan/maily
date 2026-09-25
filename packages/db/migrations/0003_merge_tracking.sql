-- Exact record of what a merge moved, so revert moves back only the loser's rows.
ALTER TABLE profile_merges ADD COLUMN moved_event_ids uuid[] NOT NULL DEFAULT '{}';
ALTER TABLE profile_merges ADD COLUMN moved_order_ids text[] NOT NULL DEFAULT '{}';

-- What a human scheduled or approved is exactly what gets sent: the template version and the
-- definitions (versions) of audience segments are pinned at schedule/approve time.
ALTER TABLE campaigns ADD COLUMN template_version integer;
ALTER TABLE campaigns ADD COLUMN audience_versions jsonb;

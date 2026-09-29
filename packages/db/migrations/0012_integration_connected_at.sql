-- When the current OAuth grant was issued. created_at records the first install only, so a
-- reconnect (new token, fresh backfill) would otherwise be indistinguishable from the original.
ALTER TABLE integrations ADD COLUMN IF NOT EXISTS connected_at timestamptz;
UPDATE integrations SET connected_at = created_at WHERE connected_at IS NULL AND status = 'active';

-- The webhook endpoint resolves shop -> brand on every delivery; the UNIQUE (provider, external_account)
-- index already serves that lookup, and the list endpoint filters by brand.
CREATE INDEX IF NOT EXISTS integrations_brand_idx ON integrations (brand_id, provider);

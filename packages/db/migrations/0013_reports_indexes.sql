-- Indexes backing the brand reporting, export and audit endpoints.
-- Every query in apps/api/src/routes/reports.ts is brand-scoped and time- or keyset-bounded;
-- without these the report endpoints scan whole tables across all tenants.

-- Attribution report + Shopify order truth: orders in a time window for one brand.
CREATE INDEX IF NOT EXISTS orders_brand_placed ON orders(brand_id, placed_at DESC);

-- Overview revenue series: attributed orders in a time window for one brand.
CREATE INDEX IF NOT EXISTS attributions_brand_order_at ON attributions(brand_id, order_at DESC);

-- Export listing and the per-brand pending-export limit.
CREATE INDEX IF NOT EXISTS exports_brand_created ON exports(brand_id, created_at DESC);

-- Audit log keyset pagination (newest first, stable on the bigserial id).
CREATE INDEX IF NOT EXISTS audit_brand_id ON audit_log(brand_id, id DESC);

-- Attribution touches: engagement events for a set of messages inside a time window.
CREATE INDEX IF NOT EXISTS message_events_message_at ON message_events(message_id, at) WHERE type IN ('open', 'click');

-- Revenue opportunities (packages/core/src/opportunities.ts).
--
-- A snapshot is a recomputable projection: the worker (job `opportunities.compute`) gathers durable
-- facts — counts and sums only, never profile identifiers — and stores them beside the assessment it
-- produced, so every number the UI or an agent shows can be traced to the inputs of that run, and
-- the history shows whether acting on an opportunity actually moved it.
CREATE TABLE opportunity_snapshots (
  id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  brand_id     uuid NOT NULL REFERENCES brands(id) ON DELETE CASCADE,
  computed_at  timestamptz NOT NULL DEFAULT now(),
  window_days  int NOT NULL,
  currency     text NOT NULL,
  facts        jsonb NOT NULL,
  report       jsonb NOT NULL
);
CREATE INDEX opportunity_snapshots_brand_time ON opportunity_snapshots(brand_id, computed_at DESC);
ALTER TABLE opportunity_snapshots ENABLE ROW LEVEL SECURITY;
CREATE POLICY brand_isolation ON opportunity_snapshots USING (brand_id = ANY (relay_brand_ids())) WITH CHECK (brand_id = ANY (relay_brand_ids()));
-- Evidence is produced by the worker; the API reads it and can never author or rewrite it.
REVOKE INSERT, UPDATE, DELETE ON opportunity_snapshots FROM relay_app;

-- A human (or agent key) decided an opportunity does not apply, is handled outside Relay, or should
-- wait. Dismissal only hides advice; it changes nothing about sending. Audited by the API.
CREATE TABLE opportunity_dismissals (
  brand_id      uuid NOT NULL REFERENCES brands(id) ON DELETE CASCADE,
  key           text NOT NULL,
  reason        text NOT NULL CHECK (reason IN ('not_relevant', 'handled_elsewhere', 'later')),
  note          text CHECK (char_length(note) <= 500),
  dismissed_by  text NOT NULL,
  dismissed_at  timestamptz NOT NULL DEFAULT now(),
  -- `later` snoozes until this time; NULL keeps it dismissed until someone restores it.
  until         timestamptz,
  PRIMARY KEY (brand_id, key)
);
ALTER TABLE opportunity_dismissals ENABLE ROW LEVEL SECURITY;
CREATE POLICY brand_isolation ON opportunity_dismissals USING (brand_id = ANY (relay_brand_ids())) WITH CHECK (brand_id = ANY (relay_brand_ids()));

-- Fact queries: first/last order per customer and abandoned-checkout lookups by profile.
CREATE INDEX IF NOT EXISTS orders_brand_profile_placed ON orders(brand_id, profile_id, placed_at) WHERE profile_id IS NOT NULL AND status <> 'cancelled';
CREATE INDEX IF NOT EXISTS attributions_brand_flow_order_at ON attributions(brand_id, flow_id, order_at) WHERE flow_id IS NOT NULL;

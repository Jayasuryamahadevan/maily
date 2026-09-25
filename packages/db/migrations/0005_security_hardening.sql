-- Security hardening (findings from the integration test suite).

-- 1. Partitions: RLS on a partitioned parent does not apply to direct queries on a partition.
--    The API role may only reach events through the parent table.
CREATE OR REPLACE FUNCTION relay_ensure_event_partition(month_start date) RETURNS void LANGUAGE plpgsql AS $$
DECLARE
  name text := 'events_' || to_char(month_start, 'YYYY_MM');
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_class WHERE relname = name) THEN
    EXECUTE format('CREATE TABLE %I PARTITION OF events FOR VALUES FROM (%L) TO (%L)',
      name, month_start, (month_start + interval '1 month')::date);
  END IF;
  EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', name);
  EXECUTE format('DROP POLICY IF EXISTS brand_isolation ON %I', name);
  EXECUTE format('CREATE POLICY brand_isolation ON %I USING (brand_id = ANY (relay_brand_ids())) WITH CHECK (brand_id = ANY (relay_brand_ids()))', name);
  EXECUTE format('REVOKE ALL ON %I FROM relay_app', name);
END $$;

DO $$
DECLARE r record;
BEGIN
  FOR r IN SELECT c.relname FROM pg_inherits i JOIN pg_class c ON c.oid = i.inhrelid JOIN pg_class p ON p.oid = i.inhparent WHERE p.relname = 'events' LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', r.relname);
    EXECUTE format('DROP POLICY IF EXISTS brand_isolation ON %I', r.relname);
    EXECUTE format('CREATE POLICY brand_isolation ON %I USING (brand_id = ANY (relay_brand_ids())) WITH CHECK (brand_id = ANY (relay_brand_ids()))', r.relname);
    EXECUTE format('REVOKE ALL ON %I FROM relay_app', r.relname);
  END LOOP;
END $$;

-- 2. The append-only override may only be used by the worker/owner roles, never the API role.
CREATE OR REPLACE FUNCTION relay_forbid_mutation() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF current_setting('relay.allow_erasure', true) = 'on' AND current_user <> 'relay_app' THEN
    RETURN COALESCE(NEW, OLD);
  END IF;
  RAISE EXCEPTION '% is append-only', TG_TABLE_NAME USING ERRCODE = 'insufficient_privilege';
END $$;

-- 3. Append-only coverage: deletes too, and events (only profile re-pointing by identity merges is allowed).
DROP TRIGGER IF EXISTS flow_run_steps_append_only ON flow_run_steps;
DROP TRIGGER IF EXISTS message_events_append_only ON message_events;
CREATE TRIGGER flow_run_steps_append_only BEFORE UPDATE OR DELETE ON flow_run_steps FOR EACH ROW EXECUTE FUNCTION relay_forbid_mutation();
CREATE TRIGGER message_events_append_only BEFORE UPDATE OR DELETE ON message_events FOR EACH ROW EXECUTE FUNCTION relay_forbid_mutation();

CREATE OR REPLACE FUNCTION relay_events_guard() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'UPDATE' AND (NEW.brand_id, NEW.metric, NEW.occurred_at, NEW.properties, NEW.value, NEW.source, NEW.is_machine, NEW.message_id)
       IS NOT DISTINCT FROM (OLD.brand_id, OLD.metric, OLD.occurred_at, OLD.properties, OLD.value, OLD.source, OLD.is_machine, OLD.message_id) THEN
    RETURN NEW; -- identity merge / revert re-points profile_id only
  END IF;
  RETURN relay_forbid_mutation_inline(TG_OP, TG_TABLE_NAME, NEW, OLD);
END $$;

CREATE OR REPLACE FUNCTION relay_forbid_mutation_inline(op text, tbl text, n events, o events) RETURNS events LANGUAGE plpgsql AS $$
BEGIN
  IF current_setting('relay.allow_erasure', true) = 'on' AND current_user <> 'relay_app' THEN
    RETURN COALESCE(n, o);
  END IF;
  RAISE EXCEPTION '% is append-only (%)', tbl, op USING ERRCODE = 'insufficient_privilege';
END $$;

DROP TRIGGER IF EXISTS events_append_only ON events;
CREATE TRIGGER events_append_only BEFORE UPDATE OR DELETE ON events FOR EACH ROW EXECUTE FUNCTION relay_events_guard();

-- 4. Platform tables: the API role reaches identity/session tables only through the system pool.
REVOKE ALL ON users, sessions, login_tokens, passkeys, webauthn_challenges, memberships, organizations,
  oauth_states, inbound_webhooks, privacy_requests, idempotency_keys FROM relay_app;
REVOKE INSERT, UPDATE, DELETE ON global_invalid_addresses FROM relay_app;

ALTER TABLE audit_log ENABLE ROW LEVEL SECURITY;
CREATE POLICY brand_isolation ON audit_log USING (brand_id = ANY (relay_brand_ids()))
  WITH CHECK (brand_id IS NULL OR brand_id = ANY (relay_brand_ids()));

-- Jobs double as the outbox: the API may enqueue for its brands and see only its brands' jobs.
ALTER TABLE jobs ENABLE ROW LEVEL SECURITY;
CREATE POLICY brand_isolation ON jobs USING (brand_id = ANY (relay_brand_ids()))
  WITH CHECK (brand_id IS NULL OR brand_id = ANY (relay_brand_ids()));

-- 5. Brands: created only by the system pool; the API role can update only brands in scope.
DROP POLICY IF EXISTS brand_isolation ON brands;
CREATE POLICY brand_isolation ON brands USING (id = ANY (relay_brand_ids())) WITH CHECK (id = ANY (relay_brand_ids()));
REVOKE INSERT, DELETE ON brands FROM relay_app;

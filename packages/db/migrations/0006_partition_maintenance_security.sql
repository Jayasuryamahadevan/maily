-- The scheduler calls this as relay_worker. Partition creation and policy
-- changes require table ownership, so make this one, tightly scoped function
-- execute as its relay_owner creator rather than broadly granting DDL rights.
CREATE OR REPLACE FUNCTION relay_ensure_event_partition(month_start date) RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $$
DECLARE
  name text := 'events_' || to_char(month_start, 'YYYY_MM');
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_class WHERE relname = name) THEN
    EXECUTE format('CREATE TABLE public.%I PARTITION OF public.events FOR VALUES FROM (%L) TO (%L)',
      name, month_start, (month_start + interval '1 month')::date);
  END IF;
  EXECUTE format('ALTER TABLE public.%I ENABLE ROW LEVEL SECURITY', name);
  EXECUTE format('DROP POLICY IF EXISTS brand_isolation ON public.%I', name);
  EXECUTE format('CREATE POLICY brand_isolation ON public.%I USING (brand_id = ANY (public.relay_brand_ids())) WITH CHECK (brand_id = ANY (public.relay_brand_ids()))', name);
  EXECUTE format('REVOKE ALL ON public.%I FROM relay_app', name);
END $$;

REVOKE ALL ON FUNCTION relay_ensure_event_partition(date) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION relay_ensure_event_partition(date) TO relay_worker;

-- Safe casts used by compiled segment predicates: bad user data yields NULL, never an error.
CREATE OR REPLACE FUNCTION relay_try_numeric(v text) RETURNS numeric LANGUAGE plpgsql IMMUTABLE AS $$
BEGIN RETURN v::numeric; EXCEPTION WHEN others THEN RETURN NULL; END $$;

CREATE OR REPLACE FUNCTION relay_try_timestamptz(v text) RETURNS timestamptz LANGUAGE plpgsql STABLE AS $$
BEGIN RETURN v::timestamptz; EXCEPTION WHEN others THEN RETURN NULL; END $$;

-- Monthly event partitions; the worker calls this ahead of time. Rows before any partition land in events_default.
CREATE OR REPLACE FUNCTION relay_ensure_event_partition(month_start date) RETURNS void LANGUAGE plpgsql AS $$
DECLARE
  name text := 'events_' || to_char(month_start, 'YYYY_MM');
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_class WHERE relname = name) THEN
    EXECUTE format('CREATE TABLE %I PARTITION OF events FOR VALUES FROM (%L) TO (%L)',
      name, month_start, (month_start + interval '1 month')::date);
  END IF;
END $$;

-- Pre-create partitions for last month through +3 months so the default partition stays empty.
DO $$
DECLARE m date;
BEGIN
  FOR m IN SELECT generate_series(date_trunc('month', now()) - interval '1 month', date_trunc('month', now()) + interval '3 months', interval '1 month')::date LOOP
    PERFORM relay_ensure_event_partition(m);
  END LOOP;
END $$;

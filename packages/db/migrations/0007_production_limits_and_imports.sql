-- Production safety controls: shared rate limiting, hard send capacity, and durable CSV imports.

-- The API process is intentionally stateless. Fixed-window counters live in Postgres so an
-- autoscaled fleet still enforces one limit for a principal, rather than one limit per pod.
CREATE TABLE api_rate_limit_buckets (
  subject             text NOT NULL,
  window_started_at   timestamptz NOT NULL,
  window_seconds      integer NOT NULL CHECK (window_seconds > 0 AND window_seconds <= 86400),
  hits                integer NOT NULL DEFAULT 0 CHECK (hits >= 0),
  PRIMARY KEY (subject, window_started_at, window_seconds)
);
CREATE INDEX api_rate_limit_buckets_expiry ON api_rate_limit_buckets(window_started_at);

-- A reservation is taken immediately before handing a message to a provider. Keeping accepted
-- sends reserved is deliberate: a worker crash after provider acceptance must fail closed rather
-- than risk exceeding a tenant or provider quota on replay.
CREATE TABLE daily_send_capacity (
  scope       text NOT NULL,
  day         date NOT NULL,
  reserved    integer NOT NULL DEFAULT 0 CHECK (reserved >= 0),
  updated_at  timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (scope, day)
);
CREATE INDEX daily_send_capacity_retention ON daily_send_capacity(day);

-- CSV is retained only while its asynchronous import is active. Imports are brand-scoped, have
-- a strict 20 MiB source limit, and keep a capped error summary rather than an unbounded PII log.
CREATE TABLE profile_imports (
  id                uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  brand_id          uuid NOT NULL REFERENCES brands(id) ON DELETE CASCADE,
  list_id           uuid REFERENCES lists(id) ON DELETE SET NULL,
  status            text NOT NULL DEFAULT 'draft' CHECK (status IN ('draft','queued','running','completed','failed','cancelled')),
  source_csv        text,
  source_bytes      integer NOT NULL DEFAULT 0 CHECK (source_bytes >= 0 AND source_bytes <= 20971520),
  options           jsonb NOT NULL DEFAULT '{}'::jsonb,
  total_rows        integer NOT NULL DEFAULT 0,
  processed_rows    integer NOT NULL DEFAULT 0,
  created_rows      integer NOT NULL DEFAULT 0,
  updated_rows      integer NOT NULL DEFAULT 0,
  skipped_rows      integer NOT NULL DEFAULT 0,
  error_summary     jsonb NOT NULL DEFAULT '[]'::jsonb,
  error             text,
  created_by        text NOT NULL,
  created_at        timestamptz NOT NULL DEFAULT now(),
  started_at        timestamptz,
  completed_at      timestamptz,
  expires_at        timestamptz NOT NULL DEFAULT (now() + interval '24 hours'),
  CONSTRAINT profile_import_source_size CHECK (source_csv IS NULL OR octet_length(source_csv) <= 20971520)
);
CREATE INDEX profile_imports_brand_created ON profile_imports(brand_id, created_at DESC);
CREATE INDEX profile_imports_expiry ON profile_imports(expires_at) WHERE status IN ('draft','completed','failed','cancelled');

ALTER TABLE profile_imports ENABLE ROW LEVEL SECURITY;
CREATE POLICY brand_isolation ON profile_imports
  USING (brand_id = ANY (relay_brand_ids()))
  WITH CHECK (brand_id = ANY (relay_brand_ids()));

-- These controls are reached through the system/worker connection only. The tenant API role
-- obtains import rows through RLS but can never manipulate global counters directly.
REVOKE ALL ON api_rate_limit_buckets, daily_send_capacity FROM relay_app;

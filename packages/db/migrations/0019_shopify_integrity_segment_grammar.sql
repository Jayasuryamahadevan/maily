-- 0019: Shopify data integrity (refund ledger, shop→brand history for compliance routing) and the
-- single value grammar shared by the two segment evaluators.

-- ============================================================
-- 1. Segment value grammar (must match @relay/core segment.ts segmentNumber()/segmentTime()).
--    relay_try_numeric/relay_try_timestamptz (0002) accepted far more than the in-memory evaluator
--    ('yesterday', 'epoch', US dates, session-timezone offset-less times, NaN/Infinity, 1_000, 0x10),
--    so the SQL and in-memory memberships could disagree. They stay for backwards compatibility.
-- ============================================================

-- Numbers: optional sign, digits with optional fraction, optional exponent, as IEEE double.
-- NaN/Infinity/hex/underscores never match the pattern; overflow/underflow raise and yield NULL.
CREATE OR REPLACE FUNCTION relay_seg_number(v text) RETURNS float8 LANGUAGE plpgsql IMMUTABLE AS $$
BEGIN
  IF v IS NULL OR btrim(v) !~ '^[+-]?(?:[0-9]+(?:\.[0-9]*)?|\.[0-9]+)(?:[eE][+-]?[0-9]+)?$' THEN RETURN NULL; END IF;
  RETURN btrim(v)::float8;
EXCEPTION WHEN others THEN RETURN NULL;
END $$;

-- ISO-8601 only: YYYY-MM-DD[(T| )HH:MM[:SS[.frac]][Z|±HH[[:]MM]]]. No offset = UTC (never the
-- session TimeZone). Millisecond precision (extra digits truncated). Impossible dates yield NULL.
CREATE OR REPLACE FUNCTION relay_seg_time(v text) RETURNS timestamptz LANGUAGE plpgsql STABLE AS $$
DECLARE
  m text[];
  off text;
  digits text;
  mins integer := 0;
BEGIN
  IF v IS NULL THEN RETURN NULL; END IF;
  m := regexp_match(btrim(v),
    '^([1-9][0-9]{3})-([0-9]{2})-([0-9]{2})(?:[T ]([01][0-9]|2[0-3]):([0-5][0-9])(?::([0-5][0-9])(?:\.([0-9]+))?)?(Z|[+-][01][0-9](?::?[0-5][0-9])?)?)?$');
  IF m IS NULL THEN RETURN NULL; END IF;
  off := m[8];
  IF off IS NOT NULL AND off <> 'Z' THEN
    digits := replace(substr(off, 2), ':', '');
    mins := (substr(digits, 1, 2)::int * 60 + COALESCE(NULLIF(substr(digits, 3), '')::int, 0))
            * (CASE WHEN left(off, 1) = '-' THEN -1 ELSE 1 END);
  END IF;
  RETURN make_timestamptz(m[1]::int, m[2]::int, m[3]::int, COALESCE(m[4], '0')::int, COALESCE(m[5], '0')::int,
           COALESCE(m[6], '0')::int + left(rpad(COALESCE(m[7], ''), 3, '0'), 3)::int / 1000.0, 'UTC')
         - make_interval(mins => mins);
EXCEPTION WHEN others THEN RETURN NULL;
END $$;

-- ============================================================
-- 2. Shop → brand history. integrations is UNIQUE (provider, external_account) and a disconnected
--    shop can later be connected to another brand, so the current row alone cannot say which brands
--    ever held a shop's customer data. Compliance webhooks (customers/redact, shop/redact,
--    customers/data_request) are fanned out to every brand recorded here, and the history survives
--    shop/redact deleting the integration. Holds only shop domain + brand id (no personal data).
-- ============================================================
CREATE TABLE shopify_shop_brands (
  shop               text NOT NULL,
  brand_id           uuid NOT NULL REFERENCES brands(id) ON DELETE CASCADE,
  first_connected_at timestamptz NOT NULL DEFAULT now(),
  last_connected_at  timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (shop, brand_id)
);
CREATE INDEX shopify_shop_brands_brand ON shopify_shop_brands (brand_id);
-- Platform table (like inbound_webhooks): only the worker reads it; the trigger below writes it.
REVOKE ALL ON shopify_shop_brands FROM relay_app;

-- SECURITY DEFINER: the API connects shops as relay_app, which has no privileges on the history.
CREATE FUNCTION relay_record_shop_brand() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
BEGIN
  IF NEW.provider = 'shopify' THEN
    INSERT INTO shopify_shop_brands (shop, brand_id) VALUES (lower(NEW.external_account), NEW.brand_id)
    ON CONFLICT (shop, brand_id) DO UPDATE SET last_connected_at = now();
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER integrations_record_shop_brand AFTER INSERT OR UPDATE OF brand_id, external_account, connected_at ON integrations
FOR EACH ROW EXECUTE FUNCTION relay_record_shop_brand();

INSERT INTO shopify_shop_brands (shop, brand_id, first_connected_at, last_connected_at)
SELECT lower(external_account), brand_id, created_at, COALESCE(connected_at, created_at)
FROM integrations WHERE provider = 'shopify'
ON CONFLICT DO NOTHING;
-- Deliveries recorded against a brand at intake prove that brand received that shop's data.
INSERT INTO shopify_shop_brands (shop, brand_id, first_connected_at, last_connected_at)
SELECT lower(w.account), w.brand_id, min(w.received_at), max(w.received_at)
FROM inbound_webhooks w JOIN brands b ON b.id = w.brand_id
WHERE w.provider = 'shopify'
GROUP BY 1, 2
ON CONFLICT DO NOTHING;

-- Which shop a commerce row came from, so shop/redact deletes only that shop's rows in a brand that
-- has since connected another store. NULL = recorded before 0019 (see backfill below).
ALTER TABLE orders ADD COLUMN shop text;
ALTER TABLE products ADD COLUMN shop text;
UPDATE orders o SET shop = h.shop FROM shopify_shop_brands h
WHERE h.brand_id = o.brand_id AND (SELECT count(*) FROM shopify_shop_brands x WHERE x.brand_id = o.brand_id) = 1;
UPDATE products p SET shop = h.shop FROM shopify_shop_brands h
WHERE h.brand_id = p.brand_id AND (SELECT count(*) FROM shopify_shop_brands x WHERE x.brand_id = p.brand_id) = 1;

-- ============================================================
-- 3. Refund ledger. refunds/create used to add its amount to orders.refunded while orders/updated
--    replaced it with the total from refunds[], so the result depended on delivery order and could
--    double count. Now each refund is upserted by Shopify refund id (idempotent, order-independent)
--    and orders.refunded = GREATEST(refunded_reported, sum of shop-currency refunds), where
--    refunded_reported is the order-level total from the newest order payload. Refunds never shrink,
--    so the maximum of two correct lower bounds is correct whatever arrives first.
-- ============================================================
CREATE TABLE order_refunds (
  brand_id          uuid NOT NULL REFERENCES brands(id) ON DELETE CASCADE,
  refund_id         text NOT NULL,             -- Shopify refund id
  order_external_id text NOT NULL,             -- no FK: a refund may arrive before its order
  amount            numeric(14, 2) NOT NULL,
  currency          text,                      -- currency of amount; NULL = unknown (legacy payloads)
  -- Only shop-currency amounts are summed into orders.refunded (same currency as orders.total);
  -- presentment-only amounts are kept as evidence and replaced when shop-currency data arrives.
  in_shop_currency  boolean NOT NULL,
  refunded_at       timestamptz NOT NULL,
  created_at        timestamptz NOT NULL DEFAULT now(),
  updated_at        timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (brand_id, refund_id)
);
CREATE INDEX order_refunds_order ON order_refunds (brand_id, order_external_id);
ALTER TABLE order_refunds ENABLE ROW LEVEL SECURITY;
CREATE POLICY brand_isolation ON order_refunds USING (brand_id = ANY (relay_brand_ids())) WITH CHECK (brand_id = ANY (relay_brand_ids()));

ALTER TABLE orders ADD COLUMN refunded_reported numeric(14, 2) NOT NULL DEFAULT 0;
-- Existing values may include the old double count; the next order payload (webhook or nightly
-- reconciliation) overwrites refunded_reported with Shopify's own total.
UPDATE orders SET refunded_reported = refunded;

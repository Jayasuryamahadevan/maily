-- Security, privacy and data-lifecycle hardening.

-- 1. Erasure keeps only a HASH of the address (docs/ARCHITECTURE.md §8). Until now the erasure
--    suppression kept the erased person's address in plain text forever. The hash is enough to
--    refuse re-collection and sending (packages/db/src/suppression.ts checks it on every send).
CREATE TABLE erased_addresses (
  brand_id    uuid NOT NULL REFERENCES brands(id) ON DELETE CASCADE,
  email_hash  text NOT NULL,              -- sha256(lower(trim(email))), same as @relay/core emailHash()
  source      text,
  created_at  timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (brand_id, email_hash)
);
ALTER TABLE erased_addresses ENABLE ROW LEVEL SECURITY;
CREATE POLICY brand_isolation ON erased_addresses USING (brand_id = ANY (relay_brand_ids())) WITH CHECK (brand_id = ANY (relay_brand_ids()));
-- The API may check an erasure (forms, browser events, consent changes) but never create or lift one.
REVOKE INSERT, UPDATE, DELETE ON erased_addresses FROM relay_app;

INSERT INTO erased_addresses (brand_id, email_hash, source, created_at)
SELECT brand_id, encode(sha256(convert_to(lower(btrim(email::text)), 'UTF8')), 'hex'), source, created_at
FROM suppressions WHERE reason = 'erasure'
ON CONFLICT DO NOTHING;
DELETE FROM suppressions WHERE reason = 'erasure';

-- 2. Export files hold personal data: they expire (file deleted by the worker's retention task).
ALTER TABLE exports ADD COLUMN expires_at timestamptz;
ALTER TABLE exports ADD COLUMN expired_at timestamptz;
ALTER TABLE exports ADD COLUMN expired_reason text;
UPDATE exports SET expires_at = COALESCE(completed_at, created_at) + interval '7 days' WHERE status = 'done' AND expires_at IS NULL;
CREATE INDEX exports_expiry ON exports(expires_at) WHERE file_path IS NOT NULL;

-- 3. TOTP replay protection: a code (time step) can be used once.
ALTER TABLE users ADD COLUMN totp_last_step bigint;

-- 4. Retention sweeps (apps/worker/src/scheduler.ts) select by status and age.
CREATE INDEX IF NOT EXISTS jobs_finished ON jobs(finished_at) WHERE status IN ('done', 'dead');
CREATE INDEX IF NOT EXISTS inbound_webhooks_processed ON inbound_webhooks(processed_at) WHERE status IN ('processed', 'ignored');
CREATE INDEX IF NOT EXISTS form_submissions_unconfirmed ON form_submissions(created_at) WHERE status <> 'confirmed';
CREATE INDEX IF NOT EXISTS form_submissions_email ON form_submissions(brand_id, email);

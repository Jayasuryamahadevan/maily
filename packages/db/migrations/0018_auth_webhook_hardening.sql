-- Authentication and webhook-intake hardening.

-- 1. TOTP re-enrollment keeps the current factor active until the new one is confirmed. `setup`
--    writes the candidate secret here (after proving the current code when MFA is enabled);
--    `enable` promotes it into totp_secret_sealed once a code from it verifies. Previously setup
--    overwrote the live secret and switched MFA off, so any session could strip a user's MFA.
ALTER TABLE users ADD COLUMN IF NOT EXISTS totp_pending_secret_sealed text;

-- 2. Shopify signs only the body with the app-wide secret; X-Shopify-Webhook-Id, -Shop-Domain,
--    -Topic and -Triggered-At are unsigned. Deduplicating on the webhook id alone therefore let a
--    captured signed body be replayed under a fresh id (or another shop's domain). The hash of
--    topic + exact signed bytes is the replay-proof identity of a delivery. NULL for SES rows.
ALTER TABLE inbound_webhooks ADD COLUMN IF NOT EXISTS payload_sha256 text;
CREATE UNIQUE INDEX IF NOT EXISTS inbound_webhooks_payload_dedupe
  ON inbound_webhooks (provider, topic, payload_sha256) WHERE payload_sha256 IS NOT NULL;

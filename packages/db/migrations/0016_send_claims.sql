-- Exclusive send claims and exactly-once send accounting.
--
-- claim_token / claimed_until: a send attempt owns a message row only while it holds the
-- current token and the lease has not expired. Every status write in the send pipeline is a
-- compare-and-set on the token, so two concurrent callers with the same idempotency key can
-- never both reserve capacity or both reach the provider, and a slow caller cannot regress a
-- row another caller already finished. Rows found in 'sending' with an expired lease are the
-- ambiguous-after-crash case and are never resent.
--
-- accounting_pending: set together with status='sent' + provider_message_id immediately after
-- provider acceptance; cleared (exactly once, under a row lock) by the transaction that writes
-- the daily rollups and the Received Email event. A crash or DB fault between the two leaves a
-- durable marker that a retry or the scheduler's sweep completes without double counting.
ALTER TABLE messages
  ADD COLUMN claim_token uuid,
  ADD COLUMN claimed_until timestamptz,
  ADD COLUMN accounting_pending boolean NOT NULL DEFAULT false;

CREATE INDEX messages_accounting_pending ON messages(brand_id, sent_at) WHERE accounting_pending;

-- Per-campaign deferred retry jobs select by (brand, campaign) and due time.
CREATE INDEX messages_deferred_campaign ON messages(brand_id, campaign_id, deferred_until)
  WHERE status = 'deferred' AND campaign_id IS NOT NULL;

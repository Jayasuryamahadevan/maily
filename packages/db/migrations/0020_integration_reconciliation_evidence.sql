-- A compact, non-sensitive summary of the last successful Shopify reconciliation.
-- `inbound_webhooks` remains the immutable delivery record; this is a current operational
-- projection used by marketers and MCP agents to decide whether reports can be trusted.
ALTER TABLE integrations
  ADD COLUMN IF NOT EXISTS last_reconciliation jsonb;

-- The operating brief is shown on the brand overview and is also an MCP diagnostic. These partial
-- indexes keep its short-window counts bounded as a brand's immutable message/event history grows.

CREATE INDEX IF NOT EXISTS messages_brand_marketing_sent
  ON messages(brand_id, sent_at DESC)
  WHERE kind = 'marketing' AND sent_at IS NOT NULL;

CREATE INDEX IF NOT EXISTS message_events_brand_human_click_at
  ON message_events(brand_id, at DESC)
  WHERE type = 'click' AND machine = false;

CREATE INDEX IF NOT EXISTS flow_runs_brand_failed_started
  ON flow_runs(brand_id, started_at DESC)
  WHERE status = 'failed';

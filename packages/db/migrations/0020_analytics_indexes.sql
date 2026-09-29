-- Analytics dashboard + staff console read paths.

-- Brand dashboard: messages decided in a date range (send/skip/defer breakdown, channel split,
-- campaign/flow leaderboards, unique recipients). The existing messages indexes are keyed by
-- profile, campaign or flow, none of which serve a brand-wide time-range scan.
CREATE INDEX IF NOT EXISTS messages_brand_created ON messages(brand_id, created_at);

-- List growth: profiles that became subscribed in a date range.
CREATE INDEX IF NOT EXISTS profiles_brand_consent_at ON profiles(brand_id, consent_at)
  WHERE email_consent = 'subscribed' AND merged_into IS NULL;

-- Staff console: dead-lettered jobs, newest first.
CREATE INDEX IF NOT EXISTS jobs_dead_recent ON jobs(finished_at DESC, id DESC) WHERE status = 'dead';

-- Staff console: unprocessed / failed inbound webhooks, oldest first.
CREATE INDEX IF NOT EXISTS inbound_webhooks_unprocessed ON inbound_webhooks(received_at) WHERE status IN ('pending', 'error');

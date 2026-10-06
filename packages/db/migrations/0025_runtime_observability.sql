-- Runtime observability: the internal /metrics listener (apps/api/src/metrics.ts) reads platform-wide
-- gauges every scrape. Each query must be index-backed so scraping never scans a large table.
-- Ambiguous provider failures (possibly delivered, never retried) in the last 24 hours.
CREATE INDEX IF NOT EXISTS messages_ambiguous_failed ON messages(created_at) WHERE status = 'failed' AND error LIKE 'ambiguous:%';
-- Segments whose last evaluation failed.
CREATE INDEX IF NOT EXISTS segments_eval_error ON segments(brand_id) WHERE eval_status = 'error';

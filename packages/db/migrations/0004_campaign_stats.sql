-- Audience snapshot statistics, so reports can explain who was excluded before sending and why.
ALTER TABLE campaigns ADD COLUMN audience_stats jsonb;

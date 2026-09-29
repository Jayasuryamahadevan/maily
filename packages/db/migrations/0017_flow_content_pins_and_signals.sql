-- Flow safety: pinned template content per flow version, and durable wait-for-event signals.

-- 1. Live flows send exactly the template content a human published. Each flow version records
--    send node id -> template version; the worker sends that version. Editing a template
--    (templates:write) therefore no longer changes live flow mail; adopting new content is an
--    explicit, audited action requiring flows:activate. NULL = not yet pinned (drafts; they are
--    pinned at activation). A node absent from the map falls back to the latest template.
ALTER TABLE flow_versions ADD COLUMN template_versions jsonb;

-- 2. A matching event that arrives while another worker holds a run's lease is recorded here and
--    applied when the lease frees, instead of being lost (which sent the run down its timeout
--    branch). The node guards against applying the signal to a later step.
ALTER TABLE flow_runs ADD COLUMN pending_event_id uuid, ADD COLUMN pending_event_node text;

-- Backfill: pin every non-draft flow version to the template content it sends today, so the
-- migration itself changes no one's mail. Make sure a snapshot row exists for each pinned version
-- (older templates may predate template_versions rows for their current version).
CREATE TEMP TABLE _flow_pins ON COMMIT DROP AS
  SELECT fv.flow_id, fv.version, n.key AS node_id, t.id AS template_id, t.brand_id, t.version AS template_version
  FROM flow_versions fv
  JOIN flows f ON f.id = fv.flow_id AND f.brand_id = fv.brand_id
  CROSS JOIN LATERAL jsonb_each(COALESCE(fv.definition->'nodes', '{}'::jsonb)) n
  JOIN templates t ON t.brand_id = fv.brand_id AND t.id::text = lower(n.value->>'templateId')
  WHERE f.status <> 'draft' AND n.value->>'type' = 'send_email';

INSERT INTO template_versions (template_id, brand_id, version, format, source, text_source, created_by)
SELECT DISTINCT t.id, t.brand_id, t.version, t.format, t.source, t.text_source, 'migration:0017'
FROM templates t JOIN _flow_pins p ON p.template_id = t.id
ON CONFLICT DO NOTHING;

UPDATE flow_versions fv SET template_versions = agg.pins
FROM (SELECT flow_id, version, jsonb_object_agg(node_id, template_version) AS pins FROM _flow_pins GROUP BY 1, 2) agg
WHERE fv.flow_id = agg.flow_id AND fv.version = agg.version AND fv.template_versions IS NULL;

UPDATE flow_versions fv SET template_versions = '{}'::jsonb
FROM flows f WHERE f.id = fv.flow_id AND f.brand_id = fv.brand_id AND f.status <> 'draft' AND fv.template_versions IS NULL;

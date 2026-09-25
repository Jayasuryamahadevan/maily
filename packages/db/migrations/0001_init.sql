-- Relay schema v1.
-- Conventions:
--   * Every brand-owned table has brand_id and a row-level-security policy that restricts rows to
--     brands listed in the session setting `relay.brand_ids` (set per transaction by the API).
--   * Append-only tables (events, audit_log, message_events, flow_run_steps) reject UPDATE/DELETE
--     except by the erasure routine, which runs as the owner role.
--   * The `jobs` table is also the transactional outbox: enqueue in the same transaction as the write.

CREATE EXTENSION IF NOT EXISTS citext;
CREATE EXTENSION IF NOT EXISTS pgcrypto;

-- Brands visible to the current session. Empty/unset → no rows.
CREATE OR REPLACE FUNCTION relay_brand_ids() RETURNS uuid[] LANGUAGE sql STABLE AS $$
  SELECT COALESCE(NULLIF(current_setting('relay.brand_ids', true), '')::uuid[], '{}'::uuid[])
$$;

CREATE OR REPLACE FUNCTION relay_forbid_mutation() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF current_setting('relay.allow_erasure', true) = 'on' THEN
    RETURN COALESCE(NEW, OLD);
  END IF;
  RAISE EXCEPTION '% is append-only', TG_TABLE_NAME USING ERRCODE = 'insufficient_privilege';
END $$;

CREATE OR REPLACE FUNCTION relay_touch_updated_at() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN NEW.updated_at = now(); RETURN NEW; END $$;

-- ============================================================
-- Identity & tenancy
-- ============================================================

CREATE TABLE users (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  email         citext NOT NULL UNIQUE,
  name          text,
  totp_secret_sealed text,
  mfa_required  boolean NOT NULL DEFAULT false,
  created_at    timestamptz NOT NULL DEFAULT now(),
  last_login_at timestamptz
);

-- Agency or company. Billing and membership live here.
CREATE TABLE organizations (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  name        text NOT NULL,
  kind        text NOT NULL DEFAULT 'brand' CHECK (kind IN ('agency', 'brand')),
  created_at  timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE memberships (
  org_id      uuid NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  user_id     uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  role        text NOT NULL CHECK (role IN ('owner', 'admin', 'marketer', 'analyst', 'viewer')),
  -- NULL = all brands in the org; otherwise restricted to these brands (agency client isolation).
  brand_ids   uuid[],
  created_at  timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (org_id, user_id)
);

-- A brand = one sender identity / store / tenant. All marketing data is brand-scoped.
CREATE TABLE brands (
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id          uuid NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  name            text NOT NULL,
  slug            text NOT NULL,
  timezone        text NOT NULL DEFAULT 'UTC',
  currency        text NOT NULL DEFAULT 'USD',
  -- CAN-SPAM requires a physical postal address in every marketing email.
  postal_address  text,
  default_from_name  text,
  default_from_email citext,
  reply_to        citext,
  -- Onboarding / anti-abuse review. Sending is blocked until approved.
  review_status   text NOT NULL DEFAULT 'pending' CHECK (review_status IN ('pending', 'approved', 'rejected')),
  review_notes    text,
  send_status     text NOT NULL DEFAULT 'warming' CHECK (send_status IN ('active', 'warming', 'throttled', 'paused', 'under_review')),
  send_status_reason text,
  send_status_changed_at timestamptz NOT NULL DEFAULT now(),
  settings        jsonb NOT NULL DEFAULT '{}'::jsonb,
  public_key      text NOT NULL UNIQUE DEFAULT ('pk_' || encode(gen_random_bytes(12), 'hex')),
  created_at      timestamptz NOT NULL DEFAULT now(),
  updated_at      timestamptz NOT NULL DEFAULT now(),
  UNIQUE (org_id, slug)
);
CREATE TRIGGER brands_touch BEFORE UPDATE ON brands FOR EACH ROW EXECUTE FUNCTION relay_touch_updated_at();

CREATE TABLE sessions (
  id          text PRIMARY KEY,           -- sha256 of the cookie token
  user_id     uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  csrf_token  text NOT NULL,
  mfa_passed  boolean NOT NULL DEFAULT false,
  ip          inet,
  user_agent  text,
  created_at  timestamptz NOT NULL DEFAULT now(),
  expires_at  timestamptz NOT NULL
);
CREATE INDEX sessions_user ON sessions(user_id);

CREATE TABLE login_tokens (
  id          text PRIMARY KEY,           -- sha256 of the emailed token
  email       citext NOT NULL,
  expires_at  timestamptz NOT NULL,
  used_at     timestamptz,
  created_at  timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE passkeys (
  id              text PRIMARY KEY,       -- credential id (base64url)
  user_id         uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  public_key      bytea NOT NULL,
  counter         bigint NOT NULL DEFAULT 0,
  transports      text[],
  name            text,
  created_at      timestamptz NOT NULL DEFAULT now(),
  last_used_at    timestamptz
);

CREATE TABLE webauthn_challenges (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id     uuid REFERENCES users(id) ON DELETE CASCADE,
  email       citext,
  challenge   text NOT NULL,
  kind        text NOT NULL CHECK (kind IN ('register', 'authenticate')),
  expires_at  timestamptz NOT NULL
);

-- API keys for server integrations and AI agents (MCP). Secret stored as sha256 only.
CREATE TABLE api_keys (
  id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  brand_id     uuid NOT NULL REFERENCES brands(id) ON DELETE CASCADE,
  name         text NOT NULL,
  prefix       text NOT NULL,             -- shown in UI, e.g. "rk_live_ab12"
  secret_hash  text NOT NULL UNIQUE,
  scopes       text[] NOT NULL,
  is_agent     boolean NOT NULL DEFAULT false,
  created_by   uuid REFERENCES users(id),
  created_at   timestamptz NOT NULL DEFAULT now(),
  last_used_at timestamptz,
  expires_at   timestamptz,
  revoked_at   timestamptz
);

-- ============================================================
-- Profiles, identity, consent
-- ============================================================

CREATE TABLE profiles (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  brand_id      uuid NOT NULL REFERENCES brands(id) ON DELETE CASCADE,
  email         citext,
  phone         text,
  external_id   text,
  first_name    text,
  last_name     text,
  timezone      text,
  country       text,
  properties    jsonb NOT NULL DEFAULT '{}'::jsonb,
  email_consent text NOT NULL DEFAULT 'never_subscribed' CHECK (email_consent IN ('subscribed', 'unsubscribed', 'never_subscribed')),
  consent_source text,                    -- form id, 'shopify_checkout', 'import:<id>', 'api'
  consent_at    timestamptz,
  consent_ip    inet,
  -- Double opt-in confirmation (CASL/GDPR evidence).
  consent_confirmed_at timestamptz,
  merged_into   uuid REFERENCES profiles(id),
  created_at    timestamptz NOT NULL DEFAULT now(),
  updated_at    timestamptz NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX profiles_brand_email ON profiles(brand_id, email) WHERE email IS NOT NULL AND merged_into IS NULL;
CREATE UNIQUE INDEX profiles_brand_external ON profiles(brand_id, external_id) WHERE external_id IS NOT NULL AND merged_into IS NULL;
CREATE INDEX profiles_brand_created ON profiles(brand_id, created_at);
CREATE INDEX profiles_props ON profiles USING gin (properties jsonb_path_ops);
CREATE TRIGGER profiles_touch BEFORE UPDATE ON profiles FOR EACH ROW EXECUTE FUNCTION relay_touch_updated_at();

-- Every merge is logged with the loser's full prior state so it can be reversed.
CREATE TABLE profile_merges (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  brand_id      uuid NOT NULL REFERENCES brands(id) ON DELETE CASCADE,
  winner_id     uuid NOT NULL REFERENCES profiles(id) ON DELETE CASCADE,
  loser_id      uuid NOT NULL REFERENCES profiles(id) ON DELETE CASCADE,
  loser_snapshot jsonb NOT NULL,
  winner_snapshot jsonb NOT NULL,
  reason        text NOT NULL,
  merged_at     timestamptz NOT NULL DEFAULT now(),
  reverted_at   timestamptz
);

CREATE TABLE suppressions (
  brand_id    uuid NOT NULL REFERENCES brands(id) ON DELETE CASCADE,
  email       citext NOT NULL,
  reason      text NOT NULL CHECK (reason IN ('hard_bounce', 'soft_bounce_limit', 'complaint', 'unsubscribe', 'manual', 'erasure', 'invalid')),
  source      text,
  message_id  uuid,
  created_at  timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (brand_id, email)
);

-- Platform-wide list of addresses proven undeliverable (hard bounce). Hashed: no PII shared across tenants.
CREATE TABLE global_invalid_addresses (
  email_hash  text PRIMARY KEY,
  reason      text NOT NULL,
  created_at  timestamptz NOT NULL DEFAULT now()
);

-- ============================================================
-- Lists, segments
-- ============================================================

CREATE TABLE lists (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  brand_id    uuid NOT NULL REFERENCES brands(id) ON DELETE CASCADE,
  name        text NOT NULL,
  double_opt_in boolean NOT NULL DEFAULT false,
  created_at  timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE list_members (
  brand_id    uuid NOT NULL REFERENCES brands(id) ON DELETE CASCADE,
  list_id     uuid NOT NULL REFERENCES lists(id) ON DELETE CASCADE,
  profile_id  uuid NOT NULL REFERENCES profiles(id) ON DELETE CASCADE,
  added_at    timestamptz NOT NULL DEFAULT now(),
  source      text,
  PRIMARY KEY (list_id, profile_id)
);
CREATE INDEX list_members_profile ON list_members(profile_id);

CREATE TABLE segments (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  brand_id      uuid NOT NULL REFERENCES brands(id) ON DELETE CASCADE,
  name          text NOT NULL,
  definition    jsonb NOT NULL,
  time_relative boolean NOT NULL DEFAULT false,
  member_count  integer NOT NULL DEFAULT 0,
  -- Evaluation observability: users can see exactly how fresh a segment is.
  last_full_eval_at timestamptz,
  last_eval_ms  integer,
  eval_status   text NOT NULL DEFAULT 'pending' CHECK (eval_status IN ('pending', 'evaluating', 'ready', 'error')),
  eval_error    text,
  version       integer NOT NULL DEFAULT 1,
  created_at    timestamptz NOT NULL DEFAULT now(),
  updated_at    timestamptz NOT NULL DEFAULT now()
);
CREATE TRIGGER segments_touch BEFORE UPDATE ON segments FOR EACH ROW EXECUTE FUNCTION relay_touch_updated_at();

CREATE TABLE segment_members (
  brand_id    uuid NOT NULL REFERENCES brands(id) ON DELETE CASCADE,
  segment_id  uuid NOT NULL REFERENCES segments(id) ON DELETE CASCADE,
  profile_id  uuid NOT NULL REFERENCES profiles(id) ON DELETE CASCADE,
  entered_at  timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (segment_id, profile_id)
);
CREATE INDEX segment_members_profile ON segment_members(profile_id);

-- Profiles whose data changed since last incremental segment pass.
CREATE TABLE dirty_profiles (
  brand_id    uuid NOT NULL,
  profile_id  uuid NOT NULL,
  marked_at   timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (brand_id, profile_id)
);

-- ============================================================
-- Events (immutable facts; monthly partitions)
-- ============================================================

CREATE TABLE events (
  id            uuid NOT NULL DEFAULT gen_random_uuid(),
  brand_id      uuid NOT NULL,
  profile_id    uuid NOT NULL,
  metric        text NOT NULL,
  occurred_at   timestamptz NOT NULL,
  received_at   timestamptz NOT NULL DEFAULT now(),
  properties    jsonb NOT NULL DEFAULT '{}'::jsonb,
  value         numeric(14, 2),           -- monetary value for revenue metrics
  source        text NOT NULL DEFAULT 'api', -- api | shopify | relay | form | import
  -- Machine opens / bot clicks, flagged at ingest; excluded from engagement by default.
  is_machine    boolean NOT NULL DEFAULT false,
  message_id    uuid,
  PRIMARY KEY (brand_id, occurred_at, id)
) PARTITION BY RANGE (occurred_at);
CREATE INDEX events_profile_metric ON events(brand_id, profile_id, metric, occurred_at DESC);
CREATE INDEX events_metric_time ON events(brand_id, metric, occurred_at DESC);
CREATE INDEX events_message ON events(message_id) WHERE message_id IS NOT NULL;
CREATE TABLE events_default PARTITION OF events DEFAULT;

-- Idempotency for event ingestion (partitioned tables can't have a global unique key on id alone).
CREATE TABLE event_dedupe (
  brand_id    uuid NOT NULL,
  key         text NOT NULL,
  event_id    uuid NOT NULL,
  created_at  timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (brand_id, key)
);

-- Mutable business facts that events reference and that can be corrected later (late tags, refunds).
CREATE TABLE orders (
  brand_id      uuid NOT NULL REFERENCES brands(id) ON DELETE CASCADE,
  external_id   text NOT NULL,            -- Shopify order id
  profile_id    uuid REFERENCES profiles(id) ON DELETE SET NULL,
  placed_at     timestamptz NOT NULL,
  currency      text NOT NULL,
  total         numeric(14, 2) NOT NULL,
  refunded      numeric(14, 2) NOT NULL DEFAULT 0,
  status        text NOT NULL DEFAULT 'placed',
  tags          text[] NOT NULL DEFAULT '{}',
  line_items    jsonb NOT NULL DEFAULT '[]'::jsonb,
  source_updated_at timestamptz NOT NULL,
  raw_hash      text,
  updated_at    timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (brand_id, external_id)
);
CREATE INDEX orders_profile ON orders(profile_id, placed_at DESC);

CREATE TABLE products (
  brand_id      uuid NOT NULL REFERENCES brands(id) ON DELETE CASCADE,
  external_id   text NOT NULL,
  title         text NOT NULL,
  handle        text,
  url           text,
  image_url     text,
  price         numeric(14, 2),
  status        text,
  updated_at    timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (brand_id, external_id)
);

-- ============================================================
-- Content
-- ============================================================

CREATE TABLE templates (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  brand_id    uuid NOT NULL REFERENCES brands(id) ON DELETE CASCADE,
  name        text NOT NULL,
  format      text NOT NULL CHECK (format IN ('mjml', 'html')),
  source      text NOT NULL,
  text_source text,                       -- optional plain-text part (auto-generated if null)
  version     integer NOT NULL DEFAULT 1,
  created_at  timestamptz NOT NULL DEFAULT now(),
  updated_at  timestamptz NOT NULL DEFAULT now()
);
CREATE TRIGGER templates_touch BEFORE UPDATE ON templates FOR EACH ROW EXECUTE FUNCTION relay_touch_updated_at();

CREATE TABLE template_versions (
  template_id uuid NOT NULL REFERENCES templates(id) ON DELETE CASCADE,
  brand_id    uuid NOT NULL REFERENCES brands(id) ON DELETE CASCADE,
  version     integer NOT NULL,
  format      text NOT NULL,
  source      text NOT NULL,
  text_source text,
  created_by  text,
  created_at  timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (template_id, version)
);

-- ============================================================
-- Sending identity & deliverability
-- ============================================================

CREATE TABLE sending_domains (
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  brand_id        uuid NOT NULL REFERENCES brands(id) ON DELETE CASCADE,
  domain          citext NOT NULL,
  -- Envelope/bounce subdomain, e.g. bounce.mail.example.com (for SPF alignment + VERP).
  return_path_domain citext,
  dkim_selector   text NOT NULL,
  dkim_private_key_sealed text NOT NULL,
  dkim_public_key text NOT NULL,
  status          text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'verified', 'failed')),
  last_check      jsonb,
  last_checked_at timestamptz,
  verified_at     timestamptz,
  warmup_started_at timestamptz,
  created_at      timestamptz NOT NULL DEFAULT now(),
  UNIQUE (domain)
);

-- Daily per-brand rollups used by the circuit breaker and deliverability dashboards.
CREATE TABLE deliverability_daily (
  brand_id     uuid NOT NULL REFERENCES brands(id) ON DELETE CASCADE,
  day          date NOT NULL,
  provider     text NOT NULL DEFAULT 'all',
  sent         integer NOT NULL DEFAULT 0,
  delivered    integer NOT NULL DEFAULT 0,
  hard_bounces integer NOT NULL DEFAULT 0,
  soft_bounces integer NOT NULL DEFAULT 0,
  policy_blocks integer NOT NULL DEFAULT 0,
  complaints   integer NOT NULL DEFAULT 0,
  unsubscribes integer NOT NULL DEFAULT 0,
  human_opens  integer NOT NULL DEFAULT 0,
  machine_opens integer NOT NULL DEFAULT 0,
  human_clicks integer NOT NULL DEFAULT 0,
  bot_clicks   integer NOT NULL DEFAULT 0,
  PRIMARY KEY (brand_id, day, provider)
);

-- Every change of a brand's send_status, with the evidence that triggered it. Shown to the customer.
CREATE TABLE enforcement_actions (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  brand_id    uuid NOT NULL REFERENCES brands(id) ON DELETE CASCADE,
  from_status text NOT NULL,
  to_status   text NOT NULL,
  actor       text NOT NULL,              -- 'system:breaker' | 'user:<id>' | 'staff:<id>'
  reasons     text[] NOT NULL,
  evidence    jsonb NOT NULL,
  created_at  timestamptz NOT NULL DEFAULT now()
);

-- ============================================================
-- Campaigns, flows, messages
-- ============================================================

CREATE TABLE campaigns (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  brand_id      uuid NOT NULL REFERENCES brands(id) ON DELETE CASCADE,
  name          text NOT NULL,
  status        text NOT NULL DEFAULT 'draft' CHECK (status IN ('draft', 'pending_approval', 'scheduled', 'sending', 'sent', 'paused', 'cancelled', 'failed')),
  template_id   uuid REFERENCES templates(id),
  subject       text,
  preheader     text,
  from_name     text,
  from_email    citext,
  audience      jsonb NOT NULL DEFAULT '{"include":[],"exclude":[]}'::jsonb,
  smart_sending_hours integer NOT NULL DEFAULT 16,
  holdout_percent numeric(5, 2) NOT NULL DEFAULT 0,
  scheduled_at  timestamptz,
  send_started_at timestamptz,
  send_finished_at timestamptz,
  recipient_count integer,
  -- Human approval (required for agent-created sends without campaigns:send).
  requested_by  text,
  approved_by   uuid REFERENCES users(id),
  approved_at   timestamptz,
  created_by    text,
  version       integer NOT NULL DEFAULT 1,
  created_at    timestamptz NOT NULL DEFAULT now(),
  updated_at    timestamptz NOT NULL DEFAULT now()
);
CREATE TRIGGER campaigns_touch BEFORE UPDATE ON campaigns FOR EACH ROW EXECUTE FUNCTION relay_touch_updated_at();

CREATE TABLE campaign_recipients (
  campaign_id uuid NOT NULL REFERENCES campaigns(id) ON DELETE CASCADE,
  brand_id    uuid NOT NULL,
  profile_id  uuid NOT NULL REFERENCES profiles(id) ON DELETE CASCADE,
  batch       integer NOT NULL,
  holdout     boolean NOT NULL DEFAULT false,
  status      text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'done')),
  PRIMARY KEY (campaign_id, profile_id)
);
CREATE INDEX campaign_recipients_batch ON campaign_recipients(campaign_id, batch, status);

CREATE TABLE flows (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  brand_id      uuid NOT NULL REFERENCES brands(id) ON DELETE CASCADE,
  name          text NOT NULL,
  status        text NOT NULL DEFAULT 'draft' CHECK (status IN ('draft', 'live', 'paused', 'archived')),
  definition    jsonb NOT NULL,
  trigger_type  text NOT NULL,
  trigger_key   text,                     -- metric name / segment id / list id, indexed for fast trigger lookup
  version       integer NOT NULL DEFAULT 1,
  created_by    text,
  created_at    timestamptz NOT NULL DEFAULT now(),
  updated_at    timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX flows_trigger ON flows(brand_id, trigger_type, trigger_key) WHERE status = 'live';
CREATE TRIGGER flows_touch BEFORE UPDATE ON flows FOR EACH ROW EXECUTE FUNCTION relay_touch_updated_at();

CREATE TABLE flow_versions (
  flow_id     uuid NOT NULL REFERENCES flows(id) ON DELETE CASCADE,
  brand_id    uuid NOT NULL,
  version     integer NOT NULL,
  definition  jsonb NOT NULL,
  created_by  text,
  created_at  timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (flow_id, version)
);

-- One run per entry. Durable timers: the worker claims runs with next_run_at <= now().
CREATE TABLE flow_runs (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  brand_id      uuid NOT NULL,
  flow_id       uuid NOT NULL REFERENCES flows(id) ON DELETE CASCADE,
  flow_version  integer NOT NULL,
  profile_id    uuid NOT NULL REFERENCES profiles(id) ON DELETE CASCADE,
  -- Idempotency: the same triggering event can never start two runs.
  entry_key     text NOT NULL,
  trigger_event_id uuid,
  trigger_context jsonb NOT NULL DEFAULT '{}'::jsonb,
  status        text NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'waiting', 'waiting_event', 'completed', 'exited', 'failed')),
  holdout       boolean NOT NULL DEFAULT false,
  node          text,
  wait_started_at timestamptz,
  wait_metric   text,
  next_run_at   timestamptz,
  seed          integer NOT NULL,
  steps         integer NOT NULL DEFAULT 0,
  exit_reason   text,
  locked_until  timestamptz,
  started_at    timestamptz NOT NULL DEFAULT now(),
  finished_at   timestamptz,
  UNIQUE (flow_id, entry_key)
);
CREATE INDEX flow_runs_due ON flow_runs(next_run_at) WHERE status IN ('active', 'waiting', 'waiting_event');
CREATE INDEX flow_runs_profile ON flow_runs(brand_id, profile_id, status);
CREATE INDEX flow_runs_flow_profile ON flow_runs(flow_id, profile_id, started_at DESC);

-- The per-profile execution trace: "why did / didn't this step fire?".
CREATE TABLE flow_run_steps (
  id          bigserial PRIMARY KEY,
  run_id      uuid NOT NULL REFERENCES flow_runs(id) ON DELETE CASCADE,
  brand_id    uuid NOT NULL,
  node        text,
  action      text NOT NULL,
  detail      jsonb NOT NULL DEFAULT '{}'::jsonb,
  at          timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX flow_run_steps_run ON flow_run_steps(run_id, id);

-- Flow entry attempts that were rejected (reentry guard, filter) — also part of the explanation.
CREATE TABLE flow_entry_rejections (
  id          bigserial PRIMARY KEY,
  brand_id    uuid NOT NULL,
  flow_id     uuid NOT NULL REFERENCES flows(id) ON DELETE CASCADE,
  profile_id  uuid NOT NULL,
  reason      text NOT NULL,
  trigger_event_id uuid,
  at          timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX flow_entry_rejections_profile ON flow_entry_rejections(brand_id, profile_id, at DESC);

-- Every message Relay decided about — sent, skipped or deferred — with the recorded decision.
CREATE TABLE messages (
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  brand_id        uuid NOT NULL,
  profile_id      uuid NOT NULL REFERENCES profiles(id) ON DELETE CASCADE,
  kind            text NOT NULL DEFAULT 'marketing' CHECK (kind IN ('marketing', 'transactional')),
  campaign_id     uuid REFERENCES campaigns(id) ON DELETE SET NULL,
  flow_id         uuid REFERENCES flows(id) ON DELETE SET NULL,
  flow_run_id     uuid REFERENCES flow_runs(id) ON DELETE SET NULL,
  flow_node       text,
  template_id     uuid,
  template_version integer,
  -- Idempotency: (campaign, profile) or (flow_run, node). Retries can never double-send.
  idempotency_key text NOT NULL,
  status          text NOT NULL CHECK (status IN ('queued', 'sending', 'sent', 'skipped', 'deferred', 'failed', 'delivered', 'bounced', 'complained')),
  decision        jsonb NOT NULL,
  skip_reason     text,
  to_email        citext,
  subject         text,
  provider        text,
  provider_message_id text,
  error           text,
  deferred_until  timestamptz,
  created_at      timestamptz NOT NULL DEFAULT now(),
  sent_at         timestamptz,
  UNIQUE (brand_id, idempotency_key)
);
CREATE INDEX messages_profile ON messages(brand_id, profile_id, created_at DESC);
CREATE INDEX messages_campaign ON messages(campaign_id) WHERE campaign_id IS NOT NULL;
CREATE INDEX messages_flow ON messages(flow_id, created_at) WHERE flow_id IS NOT NULL;
CREATE INDEX messages_provider_id ON messages(provider_message_id) WHERE provider_message_id IS NOT NULL;
CREATE INDEX messages_deferred ON messages(deferred_until) WHERE status = 'deferred';

CREATE TABLE message_events (
  id          bigserial PRIMARY KEY,
  brand_id    uuid NOT NULL,
  message_id  uuid NOT NULL REFERENCES messages(id) ON DELETE CASCADE,
  type        text NOT NULL CHECK (type IN ('delivered', 'bounce', 'complaint', 'open', 'click', 'unsubscribe', 'reject')),
  machine     boolean NOT NULL DEFAULT false,
  machine_reasons text[],
  detail      jsonb NOT NULL DEFAULT '{}'::jsonb,
  -- Provider event id, for idempotent feedback processing.
  external_id text,
  at          timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX message_events_message ON message_events(message_id, type);
CREATE UNIQUE INDEX message_events_external ON message_events(external_id) WHERE external_id IS NOT NULL;

-- Attribution ledger: each attributed order → one message, with the model used. Auditable.
CREATE TABLE attributions (
  brand_id      uuid NOT NULL REFERENCES brands(id) ON DELETE CASCADE,
  order_external_id text NOT NULL,
  message_id    uuid REFERENCES messages(id) ON DELETE SET NULL,
  campaign_id   uuid,
  flow_id       uuid,
  model         jsonb NOT NULL,
  amount        numeric(14, 2) NOT NULL,
  currency      text NOT NULL,
  reason        text NOT NULL,
  touch_at      timestamptz,
  order_at      timestamptz NOT NULL,
  computed_at   timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (brand_id, order_external_id)
);
CREATE INDEX attributions_campaign ON attributions(campaign_id) WHERE campaign_id IS NOT NULL;
CREATE INDEX attributions_flow ON attributions(flow_id) WHERE flow_id IS NOT NULL;

-- Billing meter: one row per profile actually messaged per month. Count = billable usage.
CREATE TABLE billing_usage (
  brand_id    uuid NOT NULL REFERENCES brands(id) ON DELETE CASCADE,
  period      text NOT NULL,              -- 'YYYY-MM'
  profile_id  uuid NOT NULL,
  first_sent_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (brand_id, period, profile_id)
);

-- ============================================================
-- Forms
-- ============================================================

CREATE TABLE forms (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  brand_id    uuid NOT NULL REFERENCES brands(id) ON DELETE CASCADE,
  name        text NOT NULL,
  list_id     uuid REFERENCES lists(id) ON DELETE SET NULL,
  double_opt_in boolean NOT NULL DEFAULT true,
  fields      jsonb NOT NULL DEFAULT '["email"]'::jsonb,
  success_message text NOT NULL DEFAULT 'Thanks for subscribing!',
  consent_text text NOT NULL DEFAULT 'I agree to receive marketing emails. Unsubscribe anytime.',
  status      text NOT NULL DEFAULT 'live' CHECK (status IN ('live', 'paused')),
  created_at  timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE form_submissions (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  brand_id    uuid NOT NULL,
  form_id     uuid NOT NULL REFERENCES forms(id) ON DELETE CASCADE,
  profile_id  uuid REFERENCES profiles(id) ON DELETE SET NULL,
  email       citext NOT NULL,
  status      text NOT NULL CHECK (status IN ('pending_confirmation', 'confirmed', 'rejected_bot', 'rejected_rate')),
  reject_reason text,
  ip          inet,
  user_agent  text,
  created_at  timestamptz NOT NULL DEFAULT now(),
  confirmed_at timestamptz
);
CREATE INDEX form_submissions_ip ON form_submissions(ip, created_at DESC);

-- ============================================================
-- Integrations
-- ============================================================

CREATE TABLE integrations (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  brand_id      uuid NOT NULL REFERENCES brands(id) ON DELETE CASCADE,
  provider      text NOT NULL CHECK (provider IN ('shopify')),
  external_account text NOT NULL,         -- e.g. myshop.myshopify.com
  access_token_sealed text,
  scopes        text[],
  status        text NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'disconnected', 'error')),
  status_detail text,
  backfill_status text NOT NULL DEFAULT 'pending' CHECK (backfill_status IN ('pending', 'running', 'done', 'error')),
  backfill_cursor jsonb,
  last_webhook_at timestamptz,
  last_reconciled_at timestamptz,
  created_at    timestamptz NOT NULL DEFAULT now(),
  UNIQUE (provider, external_account)
);

CREATE TABLE oauth_states (
  state       text PRIMARY KEY,
  brand_id    uuid NOT NULL REFERENCES brands(id) ON DELETE CASCADE,
  provider    text NOT NULL,
  shop        text NOT NULL,
  user_id     uuid,
  expires_at  timestamptz NOT NULL
);

-- Raw inbound webhooks: acknowledged fast, processed async, deduplicated by provider id.
CREATE TABLE inbound_webhooks (
  id            bigserial PRIMARY KEY,
  provider      text NOT NULL,
  external_id   text NOT NULL,
  topic         text NOT NULL,
  account       text NOT NULL,
  brand_id      uuid,
  triggered_at  timestamptz,
  payload       jsonb NOT NULL,
  status        text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'processed', 'ignored', 'error')),
  error         text,
  received_at   timestamptz NOT NULL DEFAULT now(),
  processed_at  timestamptz,
  UNIQUE (provider, external_id)
);

-- GDPR / privacy requests (Shopify compliance webhooks and API erasure) with proof of completion.
CREATE TABLE privacy_requests (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  brand_id      uuid REFERENCES brands(id) ON DELETE SET NULL,
  kind          text NOT NULL CHECK (kind IN ('export', 'erase', 'shop_redact')),
  subject       jsonb NOT NULL,
  source        text NOT NULL,
  status        text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'done', 'error')),
  result        jsonb,
  requested_at  timestamptz NOT NULL DEFAULT now(),
  completed_at  timestamptz,
  due_at        timestamptz NOT NULL DEFAULT (now() + interval '30 days')
);

CREATE TABLE exports (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  brand_id    uuid NOT NULL REFERENCES brands(id) ON DELETE CASCADE,
  kind        text NOT NULL,              -- profiles | flow | template | messages | full
  status      text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'done', 'error')),
  params      jsonb NOT NULL DEFAULT '{}'::jsonb,
  file_path   text,
  row_count   integer,
  requested_by text,
  error       text,
  created_at  timestamptz NOT NULL DEFAULT now(),
  completed_at timestamptz
);

-- ============================================================
-- Platform: jobs (queue + outbox), idempotency, audit
-- ============================================================

CREATE TABLE jobs (
  id          bigserial PRIMARY KEY,
  -- Priority lanes: realtime (flows, transactional, feedback) is never starved by bulk (campaigns).
  lane        text NOT NULL DEFAULT 'realtime' CHECK (lane IN ('realtime', 'bulk', 'maintenance')),
  kind        text NOT NULL,
  brand_id    uuid,
  payload     jsonb NOT NULL DEFAULT '{}'::jsonb,
  dedupe_key  text,
  status      text NOT NULL DEFAULT 'queued' CHECK (status IN ('queued', 'running', 'done', 'dead')),
  attempts    integer NOT NULL DEFAULT 0,
  max_attempts integer NOT NULL DEFAULT 8,
  run_at      timestamptz NOT NULL DEFAULT now(),
  locked_until timestamptz,
  locked_by   text,
  last_error  text,
  created_at  timestamptz NOT NULL DEFAULT now(),
  finished_at timestamptz
);
CREATE INDEX jobs_claim ON jobs(lane, run_at) WHERE status = 'queued';
CREATE INDEX jobs_running ON jobs(locked_until) WHERE status = 'running';
CREATE UNIQUE INDEX jobs_dedupe ON jobs(kind, dedupe_key) WHERE dedupe_key IS NOT NULL AND status IN ('queued', 'running');

-- API idempotency keys (Idempotency-Key header) for mutating requests.
CREATE TABLE idempotency_keys (
  scope       text NOT NULL,              -- principal id
  key         text NOT NULL,
  request_hash text NOT NULL,
  response_status integer,
  response_body jsonb,
  created_at  timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (scope, key)
);

CREATE TABLE audit_log (
  id          bigserial PRIMARY KEY,
  org_id      uuid,
  brand_id    uuid,
  actor       text NOT NULL,              -- user:<id> | apikey:<id> | agent:<id> | system:<component>
  action      text NOT NULL,
  target      text,
  detail      jsonb NOT NULL DEFAULT '{}'::jsonb,
  ip          inet,
  at          timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX audit_brand ON audit_log(brand_id, at DESC);
CREATE INDEX audit_org ON audit_log(org_id, at DESC);

-- Append-only enforcement
CREATE TRIGGER audit_log_append_only BEFORE UPDATE OR DELETE ON audit_log FOR EACH ROW EXECUTE FUNCTION relay_forbid_mutation();
CREATE TRIGGER flow_run_steps_append_only BEFORE UPDATE ON flow_run_steps FOR EACH ROW EXECUTE FUNCTION relay_forbid_mutation();
CREATE TRIGGER message_events_append_only BEFORE UPDATE ON message_events FOR EACH ROW EXECUTE FUNCTION relay_forbid_mutation();
CREATE TRIGGER enforcement_actions_append_only BEFORE UPDATE OR DELETE ON enforcement_actions FOR EACH ROW EXECUTE FUNCTION relay_forbid_mutation();

-- ============================================================
-- Row-level security for brand-scoped tables
-- ============================================================

DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY[
    'profiles', 'profile_merges', 'suppressions', 'lists', 'list_members', 'segments', 'segment_members',
    'events', 'orders', 'products', 'templates', 'template_versions', 'sending_domains', 'deliverability_daily',
    'enforcement_actions', 'campaigns', 'campaign_recipients', 'flows', 'flow_versions', 'flow_runs',
    'flow_run_steps', 'flow_entry_rejections', 'messages', 'message_events', 'attributions', 'billing_usage',
    'forms', 'form_submissions', 'integrations', 'exports', 'api_keys', 'event_dedupe', 'dirty_profiles'
  ] LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('CREATE POLICY brand_isolation ON %I USING (brand_id = ANY (relay_brand_ids())) WITH CHECK (brand_id = ANY (relay_brand_ids()))', t);
  END LOOP;
END $$;

ALTER TABLE brands ENABLE ROW LEVEL SECURITY;
CREATE POLICY brand_isolation ON brands USING (id = ANY (relay_brand_ids())) WITH CHECK (true);

-- Privileges
GRANT USAGE ON SCHEMA public TO relay_app, relay_worker;
GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public TO relay_app, relay_worker;
GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA public TO relay_app, relay_worker;
ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES TO relay_app, relay_worker;
ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT USAGE, SELECT ON SEQUENCES TO relay_app, relay_worker;
-- The API may never rewrite history.
REVOKE UPDATE, DELETE ON audit_log, enforcement_actions FROM relay_app;

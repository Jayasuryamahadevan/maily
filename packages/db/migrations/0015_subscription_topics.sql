-- Recipient-managed marketing topics. Global unsubscribe/suppression remains stronger and is
-- still checked before this layer. Topics let a subscribed person decline a category of mail
-- without pretending that they consented to every category forever.
CREATE TABLE subscription_topics (
  id                 uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  brand_id           uuid NOT NULL REFERENCES brands(id) ON DELETE CASCADE,
  name               text NOT NULL CHECK (char_length(btrim(name)) BETWEEN 1 AND 120),
  description        text,
  default_subscribed boolean NOT NULL DEFAULT true,
  is_default         boolean NOT NULL DEFAULT false,
  status             text NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'archived')),
  created_at         timestamptz NOT NULL DEFAULT now(),
  updated_at         timestamptz NOT NULL DEFAULT now(),
  UNIQUE (brand_id, id)
);
CREATE UNIQUE INDEX subscription_topics_default_per_brand ON subscription_topics(brand_id) WHERE is_default;
CREATE INDEX subscription_topics_brand_status ON subscription_topics(brand_id, status, created_at);
CREATE TRIGGER subscription_topics_touch BEFORE UPDATE ON subscription_topics FOR EACH ROW EXECUTE FUNCTION relay_touch_updated_at();

-- Brand creation happens through more than one trusted path (API onboarding, seed, and test
-- fixtures). A database trigger makes the default category an invariant rather than a convention.
CREATE FUNCTION relay_create_default_subscription_topic() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  INSERT INTO subscription_topics (brand_id, name, description, default_subscribed, is_default)
  VALUES (NEW.id, 'Marketing emails', 'News, launches, offers and other marketing email.', true, true)
  ON CONFLICT (brand_id) WHERE is_default DO NOTHING;
  RETURN NEW;
END $$;
CREATE TRIGGER brands_create_default_subscription_topic AFTER INSERT ON brands
FOR EACH ROW EXECUTE FUNCTION relay_create_default_subscription_topic();

-- Every brand gets a safe default so both existing and new campaigns have an enforceable topic.
INSERT INTO subscription_topics (brand_id, name, description, default_subscribed, is_default)
SELECT id, 'Marketing emails', 'News, launches, offers and other marketing email.', true, true
FROM brands
ON CONFLICT (brand_id) WHERE is_default DO NOTHING;

CREATE TABLE profile_topic_preferences (
  brand_id  uuid NOT NULL REFERENCES brands(id) ON DELETE CASCADE,
  profile_id uuid NOT NULL REFERENCES profiles(id) ON DELETE CASCADE,
  topic_id  uuid NOT NULL REFERENCES subscription_topics(id) ON DELETE CASCADE,
  state     text NOT NULL CHECK (state IN ('subscribed', 'unsubscribed')),
  source    text NOT NULL,
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (brand_id, profile_id, topic_id)
);
CREATE INDEX profile_topic_preferences_topic ON profile_topic_preferences(brand_id, topic_id, state);

-- This append-only ledger is the consent evidence for topic-level changes. The materialized
-- preference table above is only the current projection used by the send decision.
CREATE TABLE profile_topic_preference_events (
  id          bigserial PRIMARY KEY,
  brand_id    uuid NOT NULL REFERENCES brands(id) ON DELETE CASCADE,
  profile_id  uuid NOT NULL REFERENCES profiles(id) ON DELETE CASCADE,
  topic_id    uuid NOT NULL REFERENCES subscription_topics(id) ON DELETE CASCADE,
  state       text NOT NULL CHECK (state IN ('subscribed', 'unsubscribed')),
  source      text NOT NULL,
  message_id  uuid REFERENCES messages(id) ON DELETE SET NULL,
  at          timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX profile_topic_preference_events_profile ON profile_topic_preference_events(brand_id, profile_id, at DESC);
CREATE TRIGGER profile_topic_preference_events_append_only BEFORE UPDATE OR DELETE ON profile_topic_preference_events FOR EACH ROW EXECUTE FUNCTION relay_forbid_mutation();

-- Campaigns always carry the recipient-facing category. Existing drafts/schedules retain their
-- old audience but are assigned the default category, whose default is subscribed, so migration
-- does not silently change who receives mail.
ALTER TABLE campaigns ADD COLUMN topic_id uuid REFERENCES subscription_topics(id);
ALTER TABLE messages ADD COLUMN topic_id uuid REFERENCES subscription_topics(id);
UPDATE campaigns c SET topic_id = t.id
FROM subscription_topics t
WHERE t.brand_id = c.brand_id AND t.is_default AND c.topic_id IS NULL;
CREATE INDEX campaigns_topic ON campaigns(brand_id, topic_id) WHERE topic_id IS NOT NULL;
CREATE INDEX messages_topic ON messages(brand_id, topic_id, created_at DESC) WHERE topic_id IS NOT NULL;

-- Profile merges retain the stricter topic choice and can restore both profiles' choices on
-- revert, just as their global consent and identity history already do.
ALTER TABLE profile_merges ADD COLUMN winner_topic_preferences jsonb;
ALTER TABLE profile_merges ADD COLUMN loser_topic_preferences jsonb;

ALTER TABLE subscription_topics ENABLE ROW LEVEL SECURITY;
CREATE POLICY brand_isolation ON subscription_topics USING (brand_id = ANY (relay_brand_ids())) WITH CHECK (brand_id = ANY (relay_brand_ids()));
ALTER TABLE profile_topic_preferences ENABLE ROW LEVEL SECURITY;
CREATE POLICY brand_isolation ON profile_topic_preferences USING (brand_id = ANY (relay_brand_ids())) WITH CHECK (brand_id = ANY (relay_brand_ids()));
ALTER TABLE profile_topic_preference_events ENABLE ROW LEVEL SECURITY;
CREATE POLICY brand_isolation ON profile_topic_preference_events USING (brand_id = ANY (relay_brand_ids())) WITH CHECK (brand_id = ANY (relay_brand_ids()));

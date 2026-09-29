/**
 * Recipient-controlled marketing topics. Global suppression is deliberately not represented
 * here: it is stronger and remains the first delivery check in the send pipeline.
 */
import { one, many, type Queryable } from './client.js';

export type TopicPreferenceState = 'subscribed' | 'unsubscribed';

export interface SubscriptionTopicRow {
  id: string; brand_id: string; name: string; description: string | null;
  default_subscribed: boolean; is_default: boolean; status: 'active' | 'archived';
  created_at: Date; updated_at: Date;
}

export interface TopicPreferenceRow extends SubscriptionTopicRow {
  preference_state: TopicPreferenceState;
  explicit_preference: TopicPreferenceState | null;
}

export async function activeTopic(q: Queryable, brandId: string, topicId: string) {
  return one<SubscriptionTopicRow>(q,
    `SELECT * FROM subscription_topics WHERE brand_id = $1 AND id = $2 AND status = 'active'`, [brandId, topicId]);
}

export async function defaultTopic(q: Queryable, brandId: string) {
  return one<SubscriptionTopicRow>(q,
    `SELECT * FROM subscription_topics WHERE brand_id = $1 AND is_default AND status = 'active'`, [brandId]);
}

export async function topicPreference(q: Queryable, brandId: string, profileId: string, topicId: string) {
  return one<TopicPreferenceRow>(q,
    `SELECT t.*, p.state AS explicit_preference,
            COALESCE(p.state, CASE WHEN t.default_subscribed THEN 'subscribed' ELSE 'unsubscribed' END) AS preference_state
       FROM subscription_topics t
       LEFT JOIN profile_topic_preferences p ON p.brand_id = t.brand_id AND p.profile_id = $2 AND p.topic_id = t.id
      WHERE t.brand_id = $1 AND t.id = $3 AND t.status = 'active'`, [brandId, profileId, topicId]);
}

export async function profileTopicPreferences(q: Queryable, brandId: string, profileId: string) {
  return many<TopicPreferenceRow>(q,
    `SELECT t.*, p.state AS explicit_preference,
            COALESCE(p.state, CASE WHEN t.default_subscribed THEN 'subscribed' ELSE 'unsubscribed' END) AS preference_state
       FROM subscription_topics t
       LEFT JOIN profile_topic_preferences p ON p.brand_id = t.brand_id AND p.profile_id = $2 AND p.topic_id = t.id
      WHERE t.brand_id = $1 AND t.status = 'active'
      ORDER BY t.is_default DESC, t.created_at, t.id`, [brandId, profileId]);
}

/** Change a materialized preference and append consent evidence only when its effective value changed. */
export async function setTopicPreference(q: Queryable, o: {
  brandId: string; profileId: string; topicId: string; state: TopicPreferenceState; source: string; messageId?: string | null;
}) {
  const current = await topicPreference(q, o.brandId, o.profileId, o.topicId);
  if (!current) return { changed: false, topic: null };
  if (current.preference_state === o.state) return { changed: false, topic: current };
  await q.query(
    `INSERT INTO profile_topic_preferences (brand_id, profile_id, topic_id, state, source)
     VALUES ($1,$2,$3,$4,$5)
     ON CONFLICT (brand_id, profile_id, topic_id) DO UPDATE SET state = EXCLUDED.state, source = EXCLUDED.source, updated_at = now()`,
    [o.brandId, o.profileId, o.topicId, o.state, o.source]);
  await q.query(
    `INSERT INTO profile_topic_preference_events (brand_id, profile_id, topic_id, state, source, message_id)
     VALUES ($1,$2,$3,$4,$5,$6)`,
    [o.brandId, o.profileId, o.topicId, o.state, o.source, o.messageId ?? null]);
  return { changed: true, topic: { ...current, preference_state: o.state, explicit_preference: o.state } };
}

/**
 * Send preflight: the single place that decides whether a message may be sent.
 *
 * Every outbound message — campaign or flow — passes through `decide()`. The result is
 * stored verbatim on the message row as its "decision", so any skip is explainable later
 * ("why didn't Jane get the abandoned-cart email?") without re-deriving state.
 */

export type MessageKind = 'marketing' | 'transactional';
export type ConsentState = 'subscribed' | 'unsubscribed' | 'never_subscribed';
export type BrandSendStatus = 'active' | 'warming' | 'throttled' | 'paused' | 'under_review';

export interface PreflightInput {
  kind: MessageKind;
  now: Date;
  profile: { email: string | null; consent: ConsentState; timezone?: string | null };
  /** Optional recipient-level marketing category selected by this message. */
  topic?: { name: string; subscribed: boolean; available: boolean } | null;
  /** Suppression reason for this address in this brand (or platform-wide invalid), if any. */
  suppression: string | null;
  brand: { status: BrandSendStatus; reviewApproved: boolean };
  domain: { verified: boolean; dmarcPresent: boolean } | null;
  /** Hours since the last marketing email to this profile, or null if never. */
  hoursSinceLastMarketing: number | null;
  /** Smart sending window in hours (0 disables). */
  smartSendingHours: number;
  /** Remaining capacity for this brand today under warm-up/throttle. */
  dailyCapacityRemaining: number | null;
  holdout: boolean;
  /** Recipient-local quiet hours, e.g. [21, 8] = no sends 21:00–08:00. Null disables. */
  quietHours: [number, number] | null;
}

export interface Check { name: string; pass: boolean; detail?: string }

export type Decision =
  | { outcome: 'send'; checks: Check[] }
  | { outcome: 'skip'; reason: SkipReason; checks: Check[] }
  | { outcome: 'defer'; reason: string; until: Date; checks: Check[] };

export type SkipReason =
  | 'no_email' | 'invalid_email' | 'suppressed' | 'not_subscribed' | 'brand_paused' | 'brand_not_approved'
  | 'domain_unverified' | 'dmarc_missing' | 'smart_sending' | 'holdout' | 'topic_unsubscribed' | 'topic_unavailable';

const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/;

export function decide(i: PreflightInput): Decision {
  const checks: Check[] = [];
  const fail = (name: string, reason: SkipReason, detail?: string): Decision => {
    checks.push({ name, pass: false, detail });
    return { outcome: 'skip', reason, checks };
  };
  const pass = (name: string, detail?: string) => checks.push({ name, pass: true, detail });

  // Order matters: cheapest and most fundamental checks first; first failure wins.
  if (!i.profile.email) return fail('has_email', 'no_email');
  if (!EMAIL.test(i.profile.email)) return fail('email_syntax', 'invalid_email');
  pass('has_email');

  if (i.suppression) return fail('suppression', 'suppressed', i.suppression);
  pass('suppression');

  if (i.kind === 'marketing') {
    if (i.profile.consent !== 'subscribed') return fail('consent', 'not_subscribed', i.profile.consent);
    pass('consent');
    if (i.topic && !i.topic.available) return fail('subscription_topic', 'topic_unavailable', i.topic.name);
    if (i.topic && !i.topic.subscribed) return fail('subscription_topic', 'topic_unsubscribed', i.topic.name);
    if (i.topic) pass('subscription_topic', i.topic.name);
  }

  if (!i.brand.reviewApproved) return fail('brand_review', 'brand_not_approved', 'Brand onboarding review not approved yet');
  if (i.brand.status === 'paused' || i.brand.status === 'under_review') {
    return fail('brand_status', 'brand_paused', i.brand.status);
  }
  pass('brand_status', i.brand.status);

  if (!i.domain?.verified) return fail('sending_domain', 'domain_unverified', 'SPF/DKIM not verified for sending domain');
  // Gmail, Yahoo and Microsoft require a DMARC record for bulk senders.
  if (i.kind === 'marketing' && !i.domain.dmarcPresent) return fail('dmarc', 'dmarc_missing');
  pass('sending_domain');

  if (i.holdout) return fail('holdout', 'holdout', 'Profile is in the holdout group');

  const smart = smartSendingViolation(i.kind, i.smartSendingHours, i.hoursSinceLastMarketing);
  if (smart) return fail('smart_sending', 'smart_sending', smart);
  pass('smart_sending');

  if (i.kind === 'marketing' && i.quietHours) {
    const local = localHour(i.now, i.profile.timezone);
    const [start, end] = i.quietHours;
    const quiet = start > end ? local >= start || local < end : local >= start && local < end;
    if (quiet) {
      const until = nextLocalHour(i.now, i.profile.timezone, end);
      checks.push({ name: 'quiet_hours', pass: false, detail: `Local hour ${local}` });
      return { outcome: 'defer', reason: 'quiet_hours', until, checks };
    }
    pass('quiet_hours');
  }

  if (i.dailyCapacityRemaining !== null && i.dailyCapacityRemaining <= 0) {
    const until = new Date(i.now);
    until.setUTCHours(24, 5, 0, 0);
    checks.push({ name: 'daily_capacity', pass: false, detail: `Brand is ${i.brand.status}; daily cap reached` });
    return { outcome: 'defer', reason: 'daily_capacity', until, checks };
  }
  pass('daily_capacity');

  return { outcome: 'send', checks };
}

/**
 * The frequency-cap rule, shared by decide() and the send pipeline's final in-transaction
 * re-check (which also counts in-flight 'sending' messages). Returns the failure detail, or null.
 */
export function smartSendingViolation(kind: MessageKind, windowHours: number, hoursSinceLastMarketing: number | null): string | null {
  if (kind !== 'marketing' || windowHours <= 0 || hoursSinceLastMarketing === null || hoursSinceLastMarketing >= windowHours) return null;
  return `Last marketing email ${hoursSinceLastMarketing.toFixed(1)}h ago (< ${windowHours}h)`;
}

export function localHour(now: Date, tz?: string | null): number {
  try {
    const h = new Intl.DateTimeFormat('en-US', { hour: 'numeric', hourCycle: 'h23', timeZone: tz || 'UTC' }).format(now);
    return Number(h) % 24;
  } catch {
    return now.getUTCHours();
  }
}

function nextLocalHour(now: Date, tz: string | null | undefined, hour: number): Date {
  // Step forward in 15-minute increments until local hour == target. Bounded to 25h.
  const t = new Date(now);
  for (let i = 0; i < 100; i++) {
    t.setTime(t.getTime() + 15 * 60_000);
    if (localHour(t, tz) === hour) return t;
  }
  return new Date(now.getTime() + 8 * 3_600_000);
}

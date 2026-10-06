import Link from 'next/link';
import type { ReactNode } from 'react';
import type { Check, Profile } from '@/lib/types';
import { humanize } from '@/lib/format';

export const fullName = (p: Pick<Profile, 'firstName' | 'lastName'>) => [p.firstName, p.lastName].filter(Boolean).join(' ');

interface ReasonInfo { what: string; fix?: (brandId: string) => ReactNode }

/** Plain-English meaning of each skip/defer reason, with a "how to fix" hint where one exists. */
export const REASONS: Record<string, ReasonInfo> = {
  no_email: { what: 'This profile has no email address, so there is nowhere to send.' },
  invalid_email: { what: 'The email address is not syntactically valid.', fix: () => 'Correct the address on the profile or at the source (Shopify, form, import).' },
  suppressed: { what: 'The address is on the suppression list (unsubscribe, hard bounce, complaint or manual). Suppression is checked before every send.', fix: (b) => <>See <Link href={`/b/${b}/deliverability#suppressions`}>Suppressions</Link>. Unsubscribes and complaints can only be lifted with fresh consent.</> },
  not_subscribed: { what: 'Marketing email needs “subscribed” consent. This profile is unsubscribed or never subscribed.', fix: () => 'Collect consent through a signup form or Shopify checkout opt-in.' },
  brand_paused: { what: 'Sending for this brand is paused or under review, so marketing sends are held.', fix: (b) => <>Check <Link href={`/b/${b}/deliverability`}>Deliverability</Link> for the evidence and the resume path.</> },
  brand_not_approved: { what: 'The brand’s onboarding review has not been approved yet.', fix: (b) => <>Complete the review request in <Link href={`/b/${b}/settings`}>Settings</Link>.</> },
  domain_unverified: { what: 'The sending domain’s SPF/DKIM records are not verified. Gmail and Microsoft reject unauthenticated bulk mail.', fix: (b) => <>Add the DNS records and press Verify in <Link href={`/b/${b}/deliverability#domains`}>Sending domains</Link>.</> },
  dmarc_missing: { what: 'No DMARC record on the sending domain. Gmail, Yahoo and Microsoft require DMARC for bulk senders.', fix: (b) => <>Publish a DMARC record (p=none is enough to start) — see <Link href={`/b/${b}/deliverability#domains`}>Sending domains</Link>.</> },
  smart_sending: { what: 'Smart sending: this person already got a marketing email recently, so this one was skipped to avoid over-mailing.', fix: () => 'Lower smart sending hours on the email/campaign, or set it to 0 for must-send messages.' },
  holdout: { what: 'This profile is in the holdout group — no email by design, so Relay can measure true incremental lift.' },
  quiet_hours: { what: 'It was within the brand’s quiet hours in the recipient’s local time; the send was deferred, not dropped.' },
  daily_capacity: { what: 'The brand hit its daily send cap (warm-up or throttle); the send was deferred to the next window.' },
  topic_unsubscribed: { what: 'The person opted out of this email’s subscription topic on their preferences page. Other topics can still reach them.', fix: (b) => <>Topics are managed in <Link href={`/b/${b}/settings/subscriptions`}>Settings → Subscriptions</Link>; a person’s own choice can only be changed by them.</> },
  topic_unavailable: { what: 'The email’s subscription topic is archived or missing, so Relay could not confirm the person wants this category.', fix: (b) => <>Choose an active topic for the campaign or flow email, or restore the topic in <Link href={`/b/${b}/settings/subscriptions`}>Settings → Subscriptions</Link>.</> },
  missing_profile: { what: 'The profile no longer existed when the message was decided (for example, it was erased or merged).' },
  missing_template: { what: 'The template (or the pinned template version) could not be found when the message was decided.' },
  missing_brand: { what: 'The brand could not be loaded when the message was decided.' },
};

export function reasonInfo(reason: string | null | undefined): ReasonInfo | null {
  return reason ? REASONS[reason] ?? null : null;
}

/** "reentry_window_24h" → "already entered within the last 24h" etc. */
export function rejectionText(reason: string): string {
  const w = reason.match(/^reentry_window_(\d+(?:\.\d+)?)h$/);
  if (w) return `already entered within the last ${w[1]}h (re-entry window)`;
  switch (reason) {
    case 'reentry_once': return 'already entered this flow before (re-entry: once only)';
    case 'profile_filter': return 'did not match the flow’s profile filter';
    case 'trigger_filter': case 'trigger_where': return 'trigger event did not match the trigger filters';
    case 'flow_paused': case 'flow_not_live': return 'the flow was not live';
    case 'suppressed': return 'profile is suppressed';
    case 'not_subscribed': return 'profile is not subscribed';
    default: return humanize(reason).toLowerCase();
  }
}

export const failingCheck = (checks: Check[] | undefined | null) => checks?.find((c) => !c.pass) ?? null;

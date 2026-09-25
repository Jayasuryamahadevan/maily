import type { AudienceRef, List, Segment } from '@/lib/types';

export function audienceSummary(a: { include: AudienceRef[]; exclude: AudienceRef[] } | undefined, lists: List[] = [], segments: Segment[] = []): string {
  if (!a || a.include.length === 0) return 'No audience';
  const name = (r: AudienceRef) => (r.type === 'list' ? lists : segments).find((x) => x.id === r.id)?.name ?? `${r.type} ${r.id.slice(0, 6)}`;
  const inc = a.include.map(name).join(', ');
  return a.exclude.length ? `${inc} − ${a.exclude.map(name).join(', ')}` : inc;
}

export const SKIP_REASON_HELP: Record<string, string> = {
  no_email: 'Profile has no email address.',
  invalid_email: 'Email address failed syntax validation.',
  suppressed: 'On the suppression list (unsubscribed, complained, hard bounced or manual).',
  not_subscribed: 'No marketing consent — never subscribed or unsubscribed.',
  brand_paused: 'Brand sending was paused (circuit breaker or admin) or under review.',
  brand_not_approved: 'Brand onboarding review not approved yet.',
  domain_unverified: 'Sending domain SPF/DKIM not verified.',
  dmarc_missing: 'No DMARC record — Gmail, Yahoo and Microsoft reject bulk mail without it.',
  smart_sending: 'Received another marketing email within the smart sending window.',
  holdout: 'Randomly held out as the control group to measure incrementality.',
  quiet_hours: 'Deferred until the recipient’s quiet hours end.',
  daily_capacity: 'Deferred: warm-up or throttle daily cap reached.',
};

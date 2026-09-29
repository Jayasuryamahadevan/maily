import { describe, expect, it } from 'vitest';
import { decide, localHour, smartSendingViolation, type PreflightInput } from './preflight.js';

const NOON_UTC = new Date('2026-09-25T12:00:00Z');

const ok = (o: Partial<PreflightInput> = {}): PreflightInput => ({
  kind: 'marketing',
  now: NOON_UTC,
  profile: { email: 'jane@example.com', consent: 'subscribed', timezone: 'UTC' },
  suppression: null,
  brand: { status: 'active', reviewApproved: true },
  domain: { verified: true, dmarcPresent: true },
  hoursSinceLastMarketing: null,
  smartSendingHours: 16,
  dailyCapacityRemaining: null,
  holdout: false,
  quietHours: null,
  ...o,
});

const reason = (i: PreflightInput) => {
  const d = decide(i);
  return d.outcome === 'send' ? 'send' : `${d.outcome}:${d.reason}`;
};

describe('decide: skip reasons', () => {
  it('sends when everything passes, recording every check', () => {
    const d = decide(ok());
    expect(d.outcome).toBe('send');
    expect(d.checks.every((c) => c.pass)).toBe(true);
    expect(d.checks.map((c) => c.name)).toEqual(['has_email', 'suppression', 'consent', 'brand_status', 'sending_domain', 'smart_sending', 'daily_capacity']);
  });

  it.each([
    ['no_email', { profile: { email: null, consent: 'subscribed' } }],
    ['no_email', { profile: { email: '', consent: 'subscribed' } }],
    ['invalid_email', { profile: { email: 'jane@localhost', consent: 'subscribed' } }],
    ['invalid_email', { profile: { email: 'jane example@x.com', consent: 'subscribed' } }],
    ['invalid_email', { profile: { email: 'no-at-sign.com', consent: 'subscribed' } }],
    ['suppressed', { suppression: 'hard_bounce' }],
    ['not_subscribed', { profile: { email: 'j@x.io', consent: 'unsubscribed' } }],
    ['not_subscribed', { profile: { email: 'j@x.io', consent: 'never_subscribed' } }],
    ['topic_unavailable', { topic: { name: 'Seasonal offers', subscribed: false, available: false } }],
    ['topic_unsubscribed', { topic: { name: 'Seasonal offers', subscribed: false, available: true } }],
    ['brand_not_approved', { brand: { status: 'active', reviewApproved: false } }],
    ['brand_paused', { brand: { status: 'paused', reviewApproved: true } }],
    ['brand_paused', { brand: { status: 'under_review', reviewApproved: true } }],
    ['domain_unverified', { domain: null }],
    ['domain_unverified', { domain: { verified: false, dmarcPresent: true } }],
    ['dmarc_missing', { domain: { verified: true, dmarcPresent: false } }],
    ['holdout', { holdout: true }],
    ['smart_sending', { hoursSinceLastMarketing: 3 }],
  ] as [string, Partial<PreflightInput>][])('%s', (r, o) => {
    const d = decide(ok(o));
    expect(d.outcome).toBe('skip');
    expect(d.outcome === 'skip' && d.reason).toBe(r);
    const last = d.checks.at(-1)!;
    expect(last.pass).toBe(false);
    expect(d.checks.slice(0, -1).every((c) => c.pass)).toBe(true);
  });

  it('warming and throttled brands may send', () => {
    expect(reason(ok({ brand: { status: 'warming', reviewApproved: true } }))).toBe('send');
    expect(reason(ok({ brand: { status: 'throttled', reviewApproved: true } }))).toBe('send');
  });

  it('records the suppression reason and consent state as detail', () => {
    expect(decide(ok({ suppression: 'complaint' })).checks.at(-1)).toEqual({ name: 'suppression', pass: false, detail: 'complaint' });
    expect(decide(ok({ profile: { email: 'j@x.io', consent: 'unsubscribed' } })).checks.at(-1)?.detail).toBe('unsubscribed');
  });

  it('smart sending: window boundary and disable', () => {
    expect(reason(ok({ hoursSinceLastMarketing: 15.9 }))).toBe('skip:smart_sending');
    expect(reason(ok({ hoursSinceLastMarketing: 16 }))).toBe('send');
    expect(reason(ok({ hoursSinceLastMarketing: 0, smartSendingHours: 0 }))).toBe('send');
    expect(decide(ok({ hoursSinceLastMarketing: 3 })).checks.at(-1)?.detail).toBe('Last marketing email 3.0h ago (< 16h)');
  });
});

describe('decide: order of checks (first failure wins)', () => {
  it('reports failures in the documented order as each is fixed', () => {
    const i: PreflightInput = {
      kind: 'marketing',
      now: new Date('2026-09-25T23:00:00Z'),
      profile: { email: null, consent: 'unsubscribed', timezone: 'UTC' },
      suppression: 'manual',
      brand: { status: 'paused', reviewApproved: false },
      domain: { verified: false, dmarcPresent: false },
      hoursSinceLastMarketing: 1,
      smartSendingHours: 16,
      dailyCapacityRemaining: 0,
      holdout: true,
      quietHours: [21, 8],
    };
    const seq: string[] = [];
    const fixes: ((x: PreflightInput) => void)[] = [
      (x) => { x.profile = { ...x.profile, email: 'bad' }; },
      (x) => { x.profile = { ...x.profile, email: 'jane@example.com' }; },
      (x) => { x.suppression = null; },
      (x) => { x.profile = { ...x.profile, consent: 'subscribed' }; },
      (x) => { x.brand = { ...x.brand, reviewApproved: true }; },
      (x) => { x.brand = { ...x.brand, status: 'active' }; },
      (x) => { x.domain = { verified: true, dmarcPresent: false }; },
      (x) => { x.domain = { verified: true, dmarcPresent: true }; },
      (x) => { x.holdout = false; },
      (x) => { x.hoursSinceLastMarketing = null; },
      (x) => { x.quietHours = null; },
      (x) => { x.dailyCapacityRemaining = 5; },
    ];
    seq.push(reason(i));
    for (const f of fixes) { f(i); seq.push(reason(i)); }
    expect(seq).toEqual([
      'skip:no_email', 'skip:invalid_email', 'skip:suppressed', 'skip:not_subscribed', 'skip:brand_not_approved',
      'skip:brand_paused', 'skip:domain_unverified', 'skip:dmarc_missing', 'skip:holdout', 'skip:smart_sending',
      'defer:quiet_hours', 'defer:daily_capacity', 'send',
    ]);
  });
});

describe('decide: transactional', () => {
  const tx = (o: Partial<PreflightInput> = {}) => ok({ kind: 'transactional', ...o });

  it('bypasses consent, DMARC, smart sending and quiet hours', () => {
    expect(reason(tx({ profile: { email: 'j@x.io', consent: 'unsubscribed' } }))).toBe('send');
    expect(reason(tx({ profile: { email: 'j@x.io', consent: 'never_subscribed' } }))).toBe('send');
    expect(reason(tx({ hoursSinceLastMarketing: 0.1 }))).toBe('send');
    expect(reason(tx({ domain: { verified: true, dmarcPresent: false } }))).toBe('send');
    expect(reason(tx({ quietHours: [0, 24] as [number, number], now: new Date('2026-09-25T03:00:00Z') }))).toBe('send');
    expect(decide(tx()).checks.map((c) => c.name)).not.toContain('consent');
  });

  it('still honours suppression, brand status, domain verification and capacity', () => {
    expect(reason(tx({ suppression: 'hard_bounce' }))).toBe('skip:suppressed');
    expect(reason(tx({ profile: { email: null, consent: 'subscribed' } }))).toBe('skip:no_email');
    expect(reason(tx({ brand: { status: 'paused', reviewApproved: true } }))).toBe('skip:brand_paused');
    expect(reason(tx({ domain: null }))).toBe('skip:domain_unverified');
    expect(reason(tx({ dailyCapacityRemaining: 0 }))).toBe('defer:daily_capacity');
  });
});

describe('decide: quiet hours', () => {
  const qh = (iso: string, tz: string | null, hours: [number, number] = [21, 8]) =>
    decide(ok({ now: new Date(iso), profile: { email: 'j@x.io', consent: 'subscribed', timezone: tz }, quietHours: hours }));

  it('sends outside the window', () => {
    // 12:00 in New York (EDT, UTC-4) = 16:00Z
    expect(qh('2026-09-25T16:00:00Z', 'America/New_York').outcome).toBe('send');
    // 08:00 local is the first allowed hour; 20:59 the last.
    expect(qh('2026-09-25T12:00:00Z', 'America/New_York').outcome).toBe('send');
    expect(qh('2026-09-26T00:59:00Z', 'America/New_York').outcome).toBe('send');
  });

  it('defers late evening across midnight to the next local morning', () => {
    // 23:50 on Sep 25 in New York = 03:50Z Sep 26. Next local 08:xx is 12:05Z (15-minute steps).
    const d = qh('2026-09-26T03:50:00Z', 'America/New_York');
    expect(d.outcome).toBe('defer');
    if (d.outcome !== 'defer') return;
    expect(d.reason).toBe('quiet_hours');
    expect(d.until.toISOString()).toBe('2026-09-26T12:05:00.000Z');
    expect(localHour(d.until, 'America/New_York')).toBe(8);
    expect(d.checks.at(-1)).toEqual({ name: 'quiet_hours', pass: false, detail: 'Local hour 23' });
  });

  it('defers at the start boundary and after local midnight', () => {
    const start = qh('2026-09-26T01:00:00Z', 'America/New_York'); // 21:00 local
    expect(start.outcome === 'defer' && start.until.toISOString()).toBe('2026-09-26T12:00:00.000Z');
    const early = qh('2026-09-26T06:00:00Z', 'America/New_York'); // 02:00 local
    expect(early.outcome === 'defer' && early.until.toISOString()).toBe('2026-09-26T12:00:00.000Z');
  });

  it('uses the recipient timezone, not UTC', () => {
    // 13:00Z is 22:00 in Tokyo (quiet) but 13:00 in UTC (fine).
    const tokyo = qh('2026-09-25T13:00:00Z', 'Asia/Tokyo');
    expect(tokyo.outcome === 'defer' && tokyo.until.toISOString()).toBe('2026-09-25T23:00:00.000Z');
    expect(qh('2026-09-25T13:00:00Z', 'UTC').outcome).toBe('send');
    // Missing or invalid timezone falls back to UTC.
    expect(qh('2026-09-25T22:00:00Z', null).outcome).toBe('defer');
    expect(qh('2026-09-25T13:00:00Z', 'Not/AZone').outcome).toBe('send');
    expect(qh('2026-09-25T22:00:00Z', 'Not/AZone').outcome).toBe('defer');
  });

  it('supports non-wrapping windows', () => {
    expect(qh('2026-09-25T13:30:00Z', 'UTC', [13, 14]).outcome).toBe('defer');
    expect(qh('2026-09-25T14:00:00Z', 'UTC', [13, 14]).outcome).toBe('send');
  });

  it('handles a DST change (New York falls back on 2026-11-01)', () => {
    // 22:00 EDT on Oct 31 = 02:00Z Nov 1; next 08:00 local is EST (UTC-5) = 13:00Z.
    const d = qh('2026-11-01T02:00:00Z', 'America/New_York');
    expect(d.outcome === 'defer' && d.until.toISOString()).toBe('2026-11-01T13:00:00.000Z');
  });
});

describe('decide: daily capacity', () => {
  it('defers to 00:05 UTC the next day when capacity is exhausted', () => {
    const d = decide(ok({ now: new Date('2026-09-25T15:42:10Z'), dailyCapacityRemaining: 0, brand: { status: 'warming', reviewApproved: true } }));
    expect(d.outcome).toBe('defer');
    if (d.outcome !== 'defer') return;
    expect(d.reason).toBe('daily_capacity');
    expect(d.until.toISOString()).toBe('2026-09-26T00:05:00.000Z');
    expect(d.checks.at(-1)?.detail).toMatch(/warming/);
    expect(reason(ok({ dailyCapacityRemaining: -3 }))).toBe('defer:daily_capacity');
  });

  it('rolls over month ends', () => {
    const d = decide(ok({ now: new Date('2026-09-30T23:59:00Z'), dailyCapacityRemaining: 0 }));
    expect(d.outcome === 'defer' && d.until.toISOString()).toBe('2026-10-01T00:05:00.000Z');
  });

  it('sends with remaining capacity or no cap', () => {
    expect(reason(ok({ dailyCapacityRemaining: 1 }))).toBe('send');
    expect(reason(ok({ dailyCapacityRemaining: null }))).toBe('send');
  });
});

describe('localHour', () => {
  it('returns 0–23 in the given timezone', () => {
    expect(localHour(new Date('2026-09-25T04:00:00Z'), 'America/New_York')).toBe(0);
    expect(localHour(new Date('2026-09-25T00:30:00Z'), 'UTC')).toBe(0);
    expect(localHour(new Date('2026-09-25T00:30:00Z'), 'Asia/Kolkata')).toBe(6);
    expect(localHour(new Date('2026-09-25T23:30:00Z'), undefined)).toBe(23);
  });
});

describe('smartSendingViolation', () => {
  it('is the same rule decide() applies, reusable for the hand-off re-check', () => {
    expect(smartSendingViolation('marketing', 16, 0)).toMatch(/0\.0h ago \(< 16h\)/);
    expect(smartSendingViolation('marketing', 16, 15.9)).not.toBeNull();
    expect(smartSendingViolation('marketing', 16, 16)).toBeNull();
    expect(smartSendingViolation('marketing', 16, null)).toBeNull();
    expect(smartSendingViolation('marketing', 0, 0)).toBeNull();
    expect(smartSendingViolation('transactional', 16, 0)).toBeNull();
  });
});

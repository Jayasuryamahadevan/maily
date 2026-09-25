import { describe, expect, it } from 'vitest';
import {
  classifyBounce, classifyClick, classifyOpen, DEFAULT_BREAKER, evaluateBreaker, mailboxProvider, warmupDailyCap,
  type BounceClass,
} from './deliverability.js';

describe('classifyBounce', () => {
  const table: [string, string | null, number | null, string, BounceClass, boolean][] = [
    ['5.1.1 bad mailbox', '5.1.1', 550, '550 5.1.1 <jane@x.com>: Recipient address rejected: User unknown', 'hard', true],
    ['5.1.1 taken from diagnostic text', null, 550, "550 5.1.1 The email account that you tried to reach does not exist", 'hard', true],
    ['5.1.2 bad domain', '5.1.2', 550, 'Host unknown', 'hard', true],
    ['5.1.10 null MX', '5.1.10', 550, 'Recipient address rejected', 'hard', true],
    ['5.2.1 mailbox disabled', '5.2.1', 550, 'Mailbox disabled', 'hard', true],
    ['5.2.2 mailbox full is soft', '5.2.2', 552, 'Mailbox full', 'soft', false],
    ['5.4.4 unable to route', '5.4.4', 550, 'Unable to route', 'hard', true],
    ['other 5.x.x is a permanent failure', '5.3.0', 550, 'Other mail system problem', 'hard', true],
    ['4.2.2 transient', '4.2.2', 452, 'Mailbox full, try later', 'soft', false],
    ['4.4.1 transient', '4.4.1', 421, 'Connection timed out', 'soft', false],
    ['4.7.0 transient from text', null, 421, '421 4.7.0 Try again later, closing connection', 'soft', false],
    ['5.7.515 is policy and never suppresses', '5.7.515', 550, 'Access denied, sending domain does not meet the required authentication level', 'policy', false],
    ['5.7.515 in text only', null, 550, '550 5.7.515 Access denied', 'policy', false],
    ['5.7.26 Gmail unauthenticated', null, 550, '550-5.7.26 This mail has been blocked because the sender is unauthenticated. Gmail requires all senders to authenticate with either SPF or DKIM.', 'policy', false],
    ['5.7.23 SPF', '5.7.23', 550, 'SPF validation failed', 'policy', false],
    ['DMARC text without code', null, 550, 'Message rejected due to DMARC policy', 'policy', false],
    ['generic 5.7.1 is policy', '5.7.1', 550, 'Relaying denied', 'policy', false],
    ['spamhaus listing is a block', null, 554, '554 5.7.1 Service unavailable; Client host [203.0.113.9] blocked using zen.spamhaus.org', 'block', false],
    ['spamhaus without code', null, 550, 'Rejected: IP listed by Spamhaus', 'block', false],
    ['reputation block', '5.7.1', 550, 'Our system has detected poor IP reputation', 'block', false],
    ['rate limiting', null, 421, '421 Too many connections from your IP', 'block', false],
    ['smtp 550 user unknown', null, 550, '550 user unknown', 'hard', true],
    ['smtp 550 no such user', null, 550, 'No such user here', 'hard', true],
    ['smtp 550 other', null, 550, 'Mailbox unavailable', 'unknown', false],
    ['smtp 451', null, 451, 'Local error in processing', 'soft', false],
    ['nothing known', null, null, '', 'unknown', false],
  ];

  it.each(table)('%s', (_n, enhanced, smtp, diag, cls, suppress) => {
    const v = classifyBounce(enhanced, smtp, diag);
    expect(v.class).toBe(cls);
    expect(v.suppress).toBe(suppress);
    expect(v.reason).toBeTruthy();
  });

  it('never suppresses the recipient for policy or block failures', () => {
    for (const [, e, s, d, cls] of table) {
      if (cls === 'policy' || cls === 'block') expect(classifyBounce(e, s, d).suppress).toBe(false);
    }
  });

  it('defaults the diagnostic to empty', () => {
    expect(classifyBounce('5.1.1')).toMatchObject({ class: 'hard', suppress: true });
    expect(classifyBounce(undefined, 450)).toMatchObject({ class: 'soft', suppress: false });
  });
});

describe('classifyOpen', () => {
  const human = { userAgent: 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Mobile/15E148', ip: '203.0.113.5', secondsSinceSend: 3600 };

  it('treats a normal open as human', () => {
    expect(classifyOpen(human)).toEqual({ machine: false, reasons: [] });
  });

  it.each([
    ['apple_mpp_proxy', { ip: '17.58.1.2' }],
    ['generic_user_agent', { userAgent: ' Mozilla/5.0 ' }],
    ['scanner_user_agent', { userAgent: 'Mozilla/5.0 (compatible; Barracuda Sentinel)' }],
    ['scanner_user_agent', { userAgent: 'python-requests/2.31' }],
    ['opened_within_2s', { secondsSinceSend: 1 }],
  ])('flags %s', (r, o) => {
    const a = classifyOpen({ ...human, ...o });
    expect(a.machine).toBe(true);
    expect(a.reasons).toEqual([r]);
  });

  it('does not mistake non-Apple 17x addresses or 2s opens', () => {
    expect(classifyOpen({ ...human, ip: '170.1.1.1' }).machine).toBe(false);
    expect(classifyOpen({ ...human, secondsSinceSend: 2 }).machine).toBe(false);
  });

  it('collects every reason', () => {
    expect(classifyOpen({ userAgent: 'Mozilla/5.0', ip: '17.0.0.1', secondsSinceSend: 0 }).reasons)
      .toEqual(['apple_mpp_proxy', 'generic_user_agent', 'opened_within_2s']);
  });
});

describe('classifyClick', () => {
  const human = { userAgent: 'Mozilla/5.0 (Macintosh) Safari/605', ip: '198.51.100.1', secondsSinceSend: 600, honeypot: false, burstLinks: 1 };

  it('treats a normal click as human', () => {
    expect(classifyClick(human)).toEqual({ machine: false, reasons: [] });
  });

  it.each([
    ['honeypot_link', { honeypot: true }],
    ['scanner_user_agent', { userAgent: '' }],
    ['scanner_user_agent', { userAgent: 'Mozilla/4.0 (compatible; ms-office; MSOffice 16) Microsoft Office' }],
    ['scanner_user_agent', { userAgent: 'Slackbot-LinkExpanding 1.0' }],
    ['clicked_within_10s_of_send', { secondsSinceSend: 9 }],
    ['many_links_within_5s', { burstLinks: 3 }],
  ])('flags %s', (r, o) => {
    const a = classifyClick({ ...human, ...o });
    expect(a.machine).toBe(true);
    expect(a.reasons).toEqual([r]);
  });

  it('allows boundary values', () => {
    expect(classifyClick({ ...human, secondsSinceSend: 10, burstLinks: 2 }).machine).toBe(false);
  });
});

describe('evaluateBreaker', () => {
  const w = (o: Partial<{ sent: number; hardBounces: number; complaints: number; policyBlocks: number }>) =>
    ({ sent: 1000, hardBounces: 0, complaints: 0, policyBlocks: 0, ...o });

  it('does nothing below minVolume, whatever the rates', () => {
    const v = evaluateBreaker(w({ sent: 199, complaints: 199, hardBounces: 199, policyBlocks: 199 }));
    expect(v.state).toBe('ok');
    expect(v.reasons).toEqual(['insufficient volume (199 < 200)']);
    expect(v.rates.complaint).toBe(1);
    expect(evaluateBreaker(w({ sent: 200, complaints: 1 })).state).toBe('pause'); // 0.5% at exactly minVolume
  });

  it('handles zero sends', () => {
    expect(evaluateBreaker(w({ sent: 0 }))).toEqual({ state: 'ok', reasons: ['insufficient volume (0 < 200)'], rates: { complaint: 0, bounce: 0, block: 0 } });
    expect(evaluateBreaker(w({ sent: 0 }), { ...DEFAULT_BREAKER, minVolume: 0 }).state).toBe('ok');
  });

  it.each([
    ['clean', {}, 'ok'],
    ['complaints just below warn', { complaints: 0 }, 'ok'],
    ['complaints at warn (0.08%)', { sent: 10_000, complaints: 8 }, 'throttle'],
    ['complaints just below warn', { sent: 10_000, complaints: 7 }, 'ok'],
    ['complaints at pause (0.2%)', { complaints: 2 }, 'pause'],
    ['complaints between warn and pause', { complaints: 1 }, 'throttle'],
    ['bounces at warn (2%)', { hardBounces: 20 }, 'throttle'],
    ['bounces below warn', { hardBounces: 19 }, 'ok'],
    ['bounces at pause (4%)', { hardBounces: 40 }, 'pause'],
    ['blocks at pause (5%)', { policyBlocks: 50 }, 'pause'],
    ['blocks below pause never throttle', { policyBlocks: 49 }, 'ok'],
  ] as [string, object, string][])('%s → %s', (_n, o, state) => {
    expect(evaluateBreaker(w(o)).state).toBe(state);
  });

  it('lists every tripped threshold and pause beats throttle', () => {
    const v = evaluateBreaker(w({ complaints: 5, hardBounces: 50, policyBlocks: 60 }));
    expect(v.state).toBe('pause');
    expect(v.reasons).toHaveLength(3);
    expect(v.reasons[0]).toBe('complaint rate 0.50% ≥ 0.20%');
    const t = evaluateBreaker(w({ complaints: 1, hardBounces: 25 }));
    expect(t.state).toBe('throttle');
    expect(t.reasons).toHaveLength(2);
    // Pause reasons are not mixed with throttle reasons.
    const p = evaluateBreaker(w({ complaints: 2, hardBounces: 25 }));
    expect(p).toMatchObject({ state: 'pause', reasons: ['complaint rate 0.20% ≥ 0.20%'] });
  });

  it('accepts custom thresholds', () => {
    const strict = { ...DEFAULT_BREAKER, minVolume: 10, complaintPause: 0.1 };
    expect(evaluateBreaker({ sent: 10, complaints: 1, hardBounces: 0, policyBlocks: 0 }, strict).state).toBe('pause');
  });
});

describe('warmupDailyCap', () => {
  it('starts at 250 and ramps ×1.5 per day', () => {
    expect(warmupDailyCap(0)).toBe(250);
    expect(warmupDailyCap(1)).toBe(375);
    expect(warmupDailyCap(2)).toBe(563);
    expect(warmupDailyCap(15)).toBeGreaterThan(100_000);
    expect(warmupDailyCap(-5)).toBe(250);
  });

  it('is monotonically increasing, and throttled is half', () => {
    let prev = 0, prevT = 0;
    for (let d = 0; d <= 60; d++) {
      const c = warmupDailyCap(d), t = warmupDailyCap(d, true);
      expect(c).toBeGreaterThan(prev);
      expect(t).toBeGreaterThanOrEqual(prevT);
      expect(t).toBe(Math.floor(c / 2));
      prev = c; prevT = t;
    }
  });
});

describe('mailboxProvider', () => {
  it.each([
    ['a@gmail.com', 'gmail'], ['a@GoogleMail.com', 'gmail'], ['A@GMAIL.COM', 'gmail'],
    ['a@outlook.com', 'microsoft'], ['a@hotmail.co.uk', 'microsoft'], ['a@live.com', 'microsoft'], ['a@msn.com', 'microsoft'],
    ['a@yahoo.com', 'yahoo'], ['a@yahoo.co.jp', 'yahoo'], ['a@ymail.com', 'yahoo'], ['a@aol.com', 'yahoo'], ['a@rocketmail.com', 'yahoo'],
    ['a@icloud.com', 'apple'], ['a@me.com', 'apple'], ['a@mac.com', 'apple'],
    ['a@example.com', 'other'], ['a@gmail.com.evil.io', 'other'], ['a@mygmail.com', 'other'], ['not-an-email', 'other'], ['', 'other'],
  ])('%s → %s', (e, p) => expect(mailboxProvider(e)).toBe(p));
});

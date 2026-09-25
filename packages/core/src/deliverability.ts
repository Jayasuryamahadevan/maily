/**
 * Deliverability policy: bounce classification, engagement authenticity,
 * per-brand circuit breaker, and domain warm-up.
 */

// ---------- bounces (RFC 3463 enhanced status codes) ----------

export type BounceClass = 'hard' | 'soft' | 'block' | 'policy' | 'unknown';

export interface BounceVerdict { class: BounceClass; suppress: boolean; reason: string }

/**
 * Classifies a delivery failure. `enhanced` is e.g. "5.1.1"; `smtp` e.g. 550; `diagnostic` is text.
 * Hard bounces (bad mailbox/domain) suppress permanently. Policy/block failures do NOT suppress
 * the recipient — they indicate a sender reputation/auth problem and feed the circuit breaker.
 */
export function classifyBounce(enhanced?: string | null, smtp?: number | null, diagnostic = ''): BounceVerdict {
  const d = diagnostic.toLowerCase();
  const code = enhanced ?? d.match(/\b([245])\.(\d{1,3})\.(\d{1,3})\b/)?.[0] ?? null;
  const [cls, subj, det] = (code ?? '').split('.').map(Number);

  // Generic 5.7.1 is NOT treated as auth here: it is also what Spamhaus/reputation blocks use, so
  // it falls through to the block keywords first, then to the generic 5.7.x policy branch below.
  if (/\b(spf|dkim|dmarc|5\.7\.(23|25|26|515))\b|not authenticated|authentication/.test(d) || (subj === 7 && [23, 25, 26, 515].includes(det!))) {
    return { class: 'policy', suppress: false, reason: 'Authentication/policy rejection (fix sender auth)' };
  }
  if (/blocked|blocklist|blacklist|spamhaus|reputation|rate limited|too many/.test(d)) {
    return { class: 'block', suppress: false, reason: 'Reputation or rate block' };
  }
  if (cls === 5) {
    if (subj === 1 && [1, 2, 3, 6, 10].includes(det!)) return { class: 'hard', suppress: true, reason: 'Mailbox or domain does not exist' };
    if (subj === 2 && det === 1) return { class: 'hard', suppress: true, reason: 'Mailbox disabled' };
    if (subj === 2 && det === 2) return { class: 'soft', suppress: false, reason: 'Mailbox full' };
    if (subj === 7) return { class: 'policy', suppress: false, reason: 'Rejected by policy' };
    if (subj === 4 && det === 4) return { class: 'hard', suppress: true, reason: 'Unable to route (no MX)' };
    return { class: 'hard', suppress: true, reason: `Permanent failure ${code}` };
  }
  if (cls === 4) return { class: 'soft', suppress: false, reason: `Transient failure ${code}` };
  if (smtp && smtp >= 500) {
    if (/user unknown|no such user|does not exist|invalid recipient|recipient rejected/.test(d)) {
      return { class: 'hard', suppress: true, reason: 'Unknown recipient' };
    }
    return { class: 'unknown', suppress: false, reason: `SMTP ${smtp}` };
  }
  if (smtp && smtp >= 400) return { class: 'soft', suppress: false, reason: `SMTP ${smtp}` };
  return { class: 'unknown', suppress: false, reason: 'Unclassified' };
}

/** Soft bounces become suppressions after N consecutive soft bounces with no delivery in between. */
export const SOFT_BOUNCE_SUPPRESS_AFTER = 5;

// ---------- engagement authenticity ----------

export interface OpenSignal { userAgent: string; ip: string; secondsSinceSend: number }
export interface ClickSignal extends OpenSignal {
  /** The link was an invisible honeypot link no human can see. */
  honeypot: boolean;
  /** Number of distinct links in this message clicked by this recipient within 5 seconds. */
  burstLinks: number;
}
export interface Authenticity { machine: boolean; reasons: string[] }

const SCANNER_UA = /(barracuda|mimecast|proofpoint|ironport|symantec|forcepoint|trendmicro|sophos|fireeye|safelinks|microsoft office|bingpreview|googlebot|headless|phantomjs|python-requests|curl\/|wget|go-http-client|java\/|okhttp|scrapy|linkcheck|slackbot|facebookexternalhit|twitterbot|whatsapp|skypeuripreview|discordbot)/i;

/** Apple Mail Privacy Protection prefetches through Apple proxies (17.0.0.0/8 is Apple-owned). */
function isAppleProxyIp(ip: string): boolean {
  return /^17\./.test(ip);
}

export function classifyOpen(s: OpenSignal): Authenticity {
  const reasons: string[] = [];
  if (isAppleProxyIp(s.ip)) reasons.push('apple_mpp_proxy');
  // MPP proxies send a generic UA without the Mail app identifier.
  if (/^Mozilla\/5\.0$/.test(s.userAgent.trim())) reasons.push('generic_user_agent');
  if (SCANNER_UA.test(s.userAgent)) reasons.push('scanner_user_agent');
  if (s.secondsSinceSend < 2) reasons.push('opened_within_2s');
  return { machine: reasons.length > 0, reasons };
}

export function classifyClick(s: ClickSignal): Authenticity {
  const reasons: string[] = [];
  if (s.honeypot) reasons.push('honeypot_link');
  if (SCANNER_UA.test(s.userAgent) || s.userAgent.trim() === '') reasons.push('scanner_user_agent');
  if (s.secondsSinceSend < 10) reasons.push('clicked_within_10s_of_send');
  if (s.burstLinks >= 3) reasons.push('many_links_within_5s');
  return { machine: reasons.length > 0, reasons };
}

// ---------- circuit breaker ----------

export interface WindowStats {
  sent: number;
  hardBounces: number;
  complaints: number;
  policyBlocks: number;
}

export interface BreakerThresholds {
  minVolume: number;
  complaintWarn: number; complaintPause: number;
  bounceWarn: number; bouncePause: number;
  blockPause: number;
}

/**
 * Defaults sit well inside the limits that would hurt everyone:
 * Gmail's 0.3% spam rate, and SES account review at 0.1% complaints / 5% bounces
 * (pause at 0.5% / 10%). A brand is stopped before it can damage the platform.
 */
export const DEFAULT_BREAKER: BreakerThresholds = {
  minVolume: 200,
  complaintWarn: 0.0008, complaintPause: 0.002,
  bounceWarn: 0.02, bouncePause: 0.04,
  blockPause: 0.05,
};

export interface BreakerVerdict {
  state: 'ok' | 'throttle' | 'pause';
  reasons: string[];
  rates: { complaint: number; bounce: number; block: number };
}

export function evaluateBreaker(w: WindowStats, t: BreakerThresholds = DEFAULT_BREAKER): BreakerVerdict {
  const rates = {
    complaint: w.sent ? w.complaints / w.sent : 0,
    bounce: w.sent ? w.hardBounces / w.sent : 0,
    block: w.sent ? w.policyBlocks / w.sent : 0,
  };
  const reasons: string[] = [];
  if (w.sent < t.minVolume) return { state: 'ok', reasons: [`insufficient volume (${w.sent} < ${t.minVolume})`], rates };
  const pct = (x: number) => `${(x * 100).toFixed(2)}%`;
  let state: BreakerVerdict['state'] = 'ok';
  if (rates.complaint >= t.complaintPause) { state = 'pause'; reasons.push(`complaint rate ${pct(rates.complaint)} ≥ ${pct(t.complaintPause)}`); }
  if (rates.bounce >= t.bouncePause) { state = 'pause'; reasons.push(`hard bounce rate ${pct(rates.bounce)} ≥ ${pct(t.bouncePause)}`); }
  if (rates.block >= t.blockPause) { state = 'pause'; reasons.push(`policy block rate ${pct(rates.block)} ≥ ${pct(t.blockPause)}`); }
  if (state === 'ok') {
    if (rates.complaint >= t.complaintWarn) { state = 'throttle'; reasons.push(`complaint rate ${pct(rates.complaint)} ≥ ${pct(t.complaintWarn)}`); }
    if (rates.bounce >= t.bounceWarn) { state = 'throttle'; reasons.push(`hard bounce rate ${pct(rates.bounce)} ≥ ${pct(t.bounceWarn)}`); }
  }
  return { state, reasons, rates };
}

// ---------- warm-up ----------

/**
 * Daily send cap for a new sending domain, by day since warm-up began (day 0 = first day).
 * Geometric ramp (×1.5/day from 250) — "probe capacity, add slowly": reaches ~100k/day by day 15.
 * Throttled brands get half their normal cap.
 */
export function warmupDailyCap(day: number, throttled = false): number {
  const cap = Math.round(250 * Math.pow(1.5, Math.max(0, day)));
  return throttled ? Math.floor(cap / 2) : cap;
}

/** Warm-up ends when the cap exceeds realistic volume. */
export const WARMUP_DAYS = 30;

// ---------- mailbox provider grouping (for per-provider throttles / reporting) ----------

export function mailboxProvider(email: string): 'gmail' | 'microsoft' | 'yahoo' | 'apple' | 'other' {
  const d = email.split('@')[1]?.toLowerCase() ?? '';
  if (/^(gmail|googlemail)\.com$/.test(d)) return 'gmail';
  if (/^(outlook|hotmail|live|msn)\.[a-z.]+$/.test(d)) return 'microsoft';
  if (/^(yahoo|ymail|rocketmail|aol)\.[a-z.]+$/.test(d)) return 'yahoo';
  if (/^(icloud|me|mac)\.com$/.test(d)) return 'apple';
  return 'other';
}

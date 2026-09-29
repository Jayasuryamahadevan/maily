/**
 * Inbound delivery feedback (SES via SNS, ARF complaints, RFC 3464 DSNs) normalized into one
 * event shape so suppression and the circuit breaker don't care which provider sent it.
 */
import { createPublicKey, createVerify, type KeyObject } from 'node:crypto';
import { findPart, header, originalHeaders, parseHeaderBlock, parseMime } from './mime.js';

export interface FeedbackEvent {
  type: 'delivered' | 'bounce' | 'complaint' | 'reject';
  /** Idempotency key for ingest: SNS delivers at-least-once. */
  externalId: string;
  providerMessageId?: string;
  relayMessageId?: string;
  recipient?: string;
  at: Date;
  bounce?: { enhanced?: string; smtp?: number; diagnostic?: string; providerType?: string };
  complaint?: { feedbackType?: string };
}

// ---------- SES (event publishing and legacy notifications) ----------

type Json = Record<string, unknown>;
const obj = (v: unknown): Json => (v && typeof v === 'object' && !Array.isArray(v) ? (v as Json) : {});
const arr = (v: unknown): unknown[] => (Array.isArray(v) ? v : []);
const str = (v: unknown): string | undefined => (typeof v === 'string' && v ? v : undefined);
const date = (...vs: unknown[]): Date => {
  for (const v of vs) {
    const d = typeof v === 'string' ? new Date(v) : null;
    if (d && !Number.isNaN(d.getTime())) return d;
  }
  return new Date();
};

const ENHANCED = /\b([245]\.\d{1,3}\.\d{1,3})\b/;
const SMTP = /\b([245]\d\d)\b/;

function relayIdFromMail(mail: Json): string | undefined {
  const tag = arr(obj(mail.tags).relay_message_id)[0];
  if (typeof tag === 'string' && tag) return tag;
  for (const h of arr(mail.headers)) {
    const hh = obj(h);
    if (typeof hh.name === 'string' && hh.name.toLowerCase() === 'x-relay-message-id') return str(hh.value);
  }
  return undefined;
}

/** SES recipient fields are sometimes `"Name" <addr>`; keep only the address. */
const bareAddress = (s: string) => (/<([^>]+)>/.exec(s)?.[1] ?? s).trim().toLowerCase();

/**
 * Parses an SNS HTTP body (object or JSON string). Returns [] for SubscriptionConfirmation and
 * anything unrecognized, so the webhook can always 200 after handling confirmation separately.
 */
export function parseSesNotification(snsBody: unknown): FeedbackEvent[] {
  let body: unknown = snsBody;
  if (typeof body === 'string') { try { body = JSON.parse(body); } catch { return []; } }
  const env = obj(body);
  let msg: Json;
  let baseId: string | undefined;
  if (env.Type === 'Notification' && typeof env.Message === 'string') {
    try { msg = obj(JSON.parse(env.Message)); } catch { return []; }
    baseId = str(env.MessageId);
  } else if (env.eventType || env.notificationType) {
    msg = env; // Raw SES event (e.g. from EventBridge or SNS raw message delivery).
  } else {
    return [];
  }

  const kind = str(msg.eventType) ?? str(msg.notificationType);
  const mail = obj(msg.mail);
  const providerMessageId = str(mail.messageId);
  const relayMessageId = relayIdFromMail(mail);
  const idBase = baseId ?? `${providerMessageId ?? 'unknown'}:${kind}`;
  const common = (recipient: string | undefined) => ({
    externalId: `${idBase}:${recipient ?? ''}`,
    ...(providerMessageId ? { providerMessageId } : {}),
    ...(relayMessageId ? { relayMessageId } : {}),
    ...(recipient ? { recipient } : {}),
  });

  switch (kind) {
    case 'Bounce': {
      const b = obj(msg.bounce);
      const providerType = [str(b.bounceType), str(b.bounceSubType)].filter(Boolean).join('/');
      return arr(b.bouncedRecipients).map((r0) => {
        const r = obj(r0);
        const diagnostic = str(r.diagnosticCode);
        const enhanced = str(r.status) ?? diagnostic?.match(ENHANCED)?.[1];
        const smtp = diagnostic?.match(SMTP)?.[1];
        return {
          type: 'bounce' as const,
          ...common(str(r.emailAddress) && bareAddress(str(r.emailAddress)!)),
          at: date(b.timestamp, mail.timestamp),
          bounce: {
            ...(enhanced ? { enhanced } : {}),
            ...(smtp ? { smtp: Number(smtp) } : {}),
            ...(diagnostic ? { diagnostic } : {}),
            ...(providerType ? { providerType } : {}),
          },
        };
      });
    }
    case 'Complaint': {
      const c = obj(msg.complaint);
      const feedbackType = str(c.complaintFeedbackType);
      return arr(c.complainedRecipients).map((r) => ({
        type: 'complaint' as const,
        ...common(str(obj(r).emailAddress) && bareAddress(str(obj(r).emailAddress)!)),
        at: date(c.timestamp, mail.timestamp),
        complaint: feedbackType ? { feedbackType } : {},
      }));
    }
    case 'Delivery': {
      const d = obj(msg.delivery);
      return arr(d.recipients).filter((r): r is string => typeof r === 'string').map((r) => ({
        type: 'delivered' as const,
        ...common(bareAddress(r)),
        at: date(d.timestamp, mail.timestamp),
      }));
    }
    case 'Reject': {
      const rej = obj(msg.reject);
      const reason = str(rej.reason);
      const dests = arr(mail.destination).filter((r): r is string => typeof r === 'string');
      return (dests.length ? dests : [undefined]).map((r) => ({
        type: 'reject' as const,
        ...common(r && bareAddress(r)),
        at: date(mail.timestamp),
        ...(reason ? { bounce: { diagnostic: reason, providerType: 'Reject' } } : {}),
      }));
    }
    default:
      return [];
  }
}

// ---------- SNS signature verification ----------

export type SnsMessage = Record<string, unknown>;
export type CertFetcher = (url: string) => Promise<string>;

const SNS_HOST = /^sns\.[a-z0-9-]+\.amazonaws\.com(\.cn)?$/;

const NOTIFICATION_KEYS = ['Message', 'MessageId', 'Subject', 'Timestamp', 'TopicArn', 'Type'];
const CONFIRMATION_KEYS = ['Message', 'MessageId', 'SubscribeURL', 'Timestamp', 'Token', 'TopicArn', 'Type'];

/** AWS "string to sign": key\nvalue\n pairs in fixed order; Subject only if present. */
export function snsStringToSign(msg: SnsMessage): string | null {
  const keys = msg.Type === 'Notification' ? NOTIFICATION_KEYS
    : msg.Type === 'SubscriptionConfirmation' || msg.Type === 'UnsubscribeConfirmation' ? CONFIRMATION_KEYS
      : null;
  if (!keys) return null;
  let s = '';
  for (const k of keys) {
    const v = msg[k];
    if (v === undefined || v === null) {
      if (k === 'Subject') continue;
      return null;
    }
    s += `${k}\n${String(v)}\n`;
  }
  return s;
}

export function isValidSnsCertUrl(url: string): boolean {
  try {
    const u = new URL(url);
    return u.protocol === 'https:' && SNS_HOST.test(u.hostname) && u.pathname.endsWith('.pem');
  } catch {
    return false;
  }
}

const defaultFetchCert: CertFetcher = async (url) => {
  const res = await fetch(url, { signal: AbortSignal.timeout(5_000), redirect: 'error' });
  if (!res.ok) throw new Error(`Cert fetch failed: ${res.status}`);
  return res.text();
};

/** Per-fetcher cache so an injected test fetcher never sees another fetcher's keys. */
const certCache = new WeakMap<CertFetcher, Map<string, KeyObject>>();
const CACHE_MAX = 32;

async function keyFor(url: string, fetchCert: CertFetcher): Promise<KeyObject> {
  let m = certCache.get(fetchCert);
  if (!m) { m = new Map(); certCache.set(fetchCert, m); }
  const hit = m.get(url);
  if (hit) return hit;
  // createPublicKey accepts either an X.509 certificate PEM or a public key PEM.
  let pem: string;
  try { pem = await fetchCert(url); } catch (e) { throw new SnsCertUnavailableError(`Could not fetch SNS signing certificate: ${(e as Error).message}`); }
  const key = createPublicKey(pem);
  if (m.size >= CACHE_MAX) m.delete(m.keys().next().value!);
  m.set(url, key);
  return key;
}

/**
 * Verifies an SNS message signature (SignatureVersion 1 = SHA1, 2 = SHA256). The cert URL is
 * checked against the AWS SNS host pattern first, so an attacker can't point us at their own key.
 */
export async function verifySnsSignature(msg: SnsMessage, fetchCert: CertFetcher = defaultFetchCert): Promise<boolean> {
  const url = typeof msg.SigningCertURL === 'string' ? msg.SigningCertURL : typeof msg.SigningCertUrl === 'string' ? msg.SigningCertUrl : '';
  const sig = typeof msg.Signature === 'string' ? msg.Signature : '';
  const algo = msg.SignatureVersion === '1' ? 'RSA-SHA1' : msg.SignatureVersion === '2' ? 'RSA-SHA256' : null;
  if (!algo || !sig || !isValidSnsCertUrl(url)) return false;
  const toSign = snsStringToSign(msg);
  if (toSign === null) return false;
  try {
    const key = await keyFor(url, fetchCert);
    return createVerify(algo).update(toSign, 'utf8').verify(key, sig, 'base64');
  } catch (e) {
    // A failed download is not a verdict on the message: the caller answers 5xx so SNS redelivers.
    if (e instanceof SnsCertUnavailableError) throw e;
    return false;
  }
}

/**
 * SNS retries an HTTP delivery for at most one hour (the maximum a delivery policy allows), so a
 * genuine message is never older than that when it reaches us. Two hours leaves margin for clock
 * skew and queueing; anything older is a replay of a captured, validly signed message.
 */
export const SNS_MAX_MESSAGE_AGE_MS = 2 * 60 * 60_000;
/** Tolerated clock skew for a Timestamp in the future. */
export const SNS_MAX_FUTURE_SKEW_MS = 5 * 60_000;

/**
 * Freshness check on the signed `Timestamp` (it is part of the string-to-sign, so call this only
 * after verifySnsSignature). Returns why the message is unacceptable, or null.
 */
export function snsTimestampProblem(msg: SnsMessage, now: number = Date.now()): 'missing' | 'stale' | 'future' | null {
  const t = typeof msg.Timestamp === 'string' ? Date.parse(msg.Timestamp) : NaN;
  if (Number.isNaN(t)) return 'missing';
  if (t < now - SNS_MAX_MESSAGE_AGE_MS) return 'stale';
  if (t > now + SNS_MAX_FUTURE_SKEW_MS) return 'future';
  return null;
}

export class SnsCertUnavailableError extends Error {
  override name = 'SnsCertUnavailableError';
}

// ---------- ARF (RFC 5965) ----------

export interface ArfReport {
  feedbackType: string;
  originalRecipient?: string;
  relayMessageId?: string;
  originalMessageId?: string;
}

const stripAddrType = (v: string | undefined) => v?.replace(/^rfc822\s*;\s*/i, '').replace(/^<|>$/g, '').trim() || undefined;

/**
 * Parses an abuse report. Microsoft JMRP and others redact the recipient, so correlation relies
 * on the X-Relay-Message-Id header we put in every message.
 */
export function parseArf(raw: string): ArfReport | null {
  const root = parseMime(raw);
  const report = findPart(root, (p) => p.contentType === 'message/feedback-report');
  if (!report) return null;
  const fields = parseHeaderBlock(report.body);
  const orig = originalHeaders(root);
  const relayMessageId = orig && header(orig, 'x-relay-message-id');
  const originalMessageId = orig && header(orig, 'message-id');
  const originalRecipient = stripAddrType(header(fields, 'original-rcpt-to')) ?? (orig && stripAddrType(header(orig, 'to')));
  return {
    feedbackType: (header(fields, 'feedback-type') ?? 'abuse').toLowerCase(),
    ...(originalRecipient ? { originalRecipient } : {}),
    ...(relayMessageId ? { relayMessageId } : {}),
    ...(originalMessageId ? { originalMessageId } : {}),
  };
}

// ---------- DSN (RFC 3464) ----------

export interface DsnReport {
  recipient?: string;
  action?: string;
  /** Enhanced status code, e.g. "5.1.1". */
  status?: string;
  diagnostic?: string;
  relayMessageId?: string;
}

/** Returns the first failed (else first) recipient block of a delivery-status report. */
export function parseDsn(raw: string): DsnReport | null {
  const root = parseMime(raw);
  const ds = findPart(root, (p) => p.contentType === 'message/delivery-status' || p.contentType === 'message/global-delivery-status');
  if (!ds) return null;
  // First block is per-message fields; following blank-line-separated blocks are per-recipient.
  const blocks = ds.body.replace(/\r\n/g, '\n').split(/\n\s*\n/).map(parseHeaderBlock).filter((b) => b.size > 0);
  const recips = blocks.filter((b) => b.has('final-recipient') || b.has('original-recipient') || b.has('action'));
  const pick = recips.find((b) => header(b, 'action')?.toLowerCase() === 'failed') ?? recips[0];
  const orig = originalHeaders(root);
  const relayMessageId = orig && header(orig, 'x-relay-message-id');
  const recipient = pick && stripAddrType(header(pick, 'final-recipient') ?? header(pick, 'original-recipient'));
  const action = pick && header(pick, 'action')?.toLowerCase();
  const status = pick && header(pick, 'status')?.match(ENHANCED)?.[1];
  const diagnostic = pick && header(pick, 'diagnostic-code')?.replace(/^smtp\s*;\s*/i, '');
  return {
    ...(recipient ? { recipient } : {}),
    ...(action ? { action } : {}),
    ...(status ? { status } : {}),
    ...(diagnostic ? { diagnostic } : {}),
    ...(relayMessageId ? { relayMessageId } : {}),
  };
}

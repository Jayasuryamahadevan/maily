/**
 * MIME composition + DKIM signing. We sign ourselves (rather than relying on SES Easy DKIM)
 * so the d= domain is the brand's own and so we control exactly which headers are covered:
 * RFC 8058 §3 requires List-Unsubscribe and List-Unsubscribe-Post to be in the signature,
 * otherwise Gmail/Yahoo ignore one-click unsubscribe.
 */
import { generateKeyPairSync } from 'node:crypto';
import { Readable } from 'node:stream';
import MailComposer from 'nodemailer/lib/mail-composer';
import DKIM from 'nodemailer/lib/dkim';

export interface ComposeInput {
  from: { name?: string; email: string };
  to: string;
  replyTo?: string;
  subject: string;
  html: string;
  text: string;
  /** Full `<id@domain>` or bare id; bare ids get the From domain appended. */
  messageId: string;
  /** Written as X-Relay-Message-Id so ARF complaints (which redact recipients) can be correlated. */
  relayMessageId: string;
  /** Envelope sender. Not written as a header (the receiving MTA does that); see SendRequest.returnPath. */
  returnPath?: string;
  /** Marketing mail only. Enables RFC 8058 one-click unsubscribe. */
  listUnsubscribe?: { url: string; mailto?: string };
  /** Gmail Feedback-ID, e.g. "campaignId:flowId:brandId:relay". */
  feedbackId?: string;
  headers?: Record<string, string>;
  dkim?: { domainName: string; keySelector: string; privateKey: string };
}

/** Headers covered by our DKIM signature. Missing ones are silently dropped from h=. */
export const DKIM_SIGNED_HEADERS = [
  'From', 'Sender', 'Reply-To', 'Subject', 'Date', 'Message-ID', 'To', 'Cc', 'MIME-Version',
  'Content-Type', 'Content-Transfer-Encoding', 'List-Id', 'List-Unsubscribe', 'List-Unsubscribe-Post',
  'Feedback-ID', 'X-Relay-Message-Id',
].join(':');

const HEADER_NAME = /^[!-9;-~]+$/; // RFC 5322 ftext

function assertHeaderSafe(name: string, value: string) {
  if (!HEADER_NAME.test(name)) throw new Error(`Invalid header name: ${JSON.stringify(name)}`);
  if (/[\r\n]/.test(value)) throw new Error(`Header ${name} contains a line break`);
}

export function normalizeMessageId(id: string, fallbackDomain: string): string {
  const bare = id.trim().replace(/^<|>$/g, '');
  if (!bare || /[\s<>]/.test(bare)) throw new Error(`Invalid Message-ID: ${id}`);
  return `<${bare.includes('@') ? bare : `${bare}@${fallbackDomain}`}>`;
}

export async function composeMessage(m: ComposeInput): Promise<{ raw: Buffer; messageId: string }> {
  const fromDomain = m.from.email.split('@')[1] ?? 'localhost';
  const messageId = normalizeMessageId(m.messageId, fromDomain);

  // `prepared` stops nodemailer from MIME-encoding/folding values we already formatted.
  const headers: Record<string, { prepared: true; value: string }> = {};
  const add = (k: string, v: string) => { assertHeaderSafe(k, v); headers[k] = { prepared: true, value: v }; };
  for (const [k, v] of Object.entries(m.headers ?? {})) add(k, v);
  add('X-Relay-Message-Id', m.relayMessageId);
  if (m.feedbackId) add('Feedback-ID', m.feedbackId);
  if (m.listUnsubscribe) {
    const parts = [`<${m.listUnsubscribe.url}>`];
    if (m.listUnsubscribe.mailto) parts.push(`<${m.listUnsubscribe.mailto.startsWith('mailto:') ? '' : 'mailto:'}${m.listUnsubscribe.mailto}>`);
    add('List-Unsubscribe', parts.join(', '));
    add('List-Unsubscribe-Post', 'List-Unsubscribe=One-Click');
  }

  const composer = new MailComposer({
    from: m.from.name ? { name: m.from.name, address: m.from.email } : m.from.email,
    to: m.to,
    ...(m.replyTo ? { replyTo: m.replyTo } : {}),
    subject: m.subject.replace(/[\r\n]+/g, ' '),
    html: m.html,
    text: m.text,
    messageId,
    headers,
    newline: 'windows',
    // Template content must never pull local files or URLs into the message.
    disableFileAccess: true,
    disableUrlAccess: true,
  });
  let raw = await composer.compile().build();

  if (m.dkim) {
    const signer = new DKIM({
      domainName: m.dkim.domainName,
      keySelector: m.dkim.keySelector,
      privateKey: m.dkim.privateKey,
      headerFieldNames: DKIM_SIGNED_HEADERS,
    });
    raw = await streamToBuffer(signer.sign(raw));
    if (!/^DKIM-Signature:/i.test(raw.subarray(0, 20).toString('latin1'))) throw new Error('DKIM signing failed (bad private key?)');
  }
  return { raw, messageId };
}

async function streamToBuffer(s: Readable): Promise<Buffer> {
  const chunks: Buffer[] = [];
  for await (const c of s) chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c as string));
  return Buffer.concat(chunks);
}

/** RSA-2048: the widest-supported DKIM key size (1024 is deprecated, ed25519 is not universal). */
export function generateDkimKeyPair(): { privateKeyPem: string; publicKeyDns: string } {
  const { privateKey, publicKey } = generateKeyPairSync('rsa', {
    modulusLength: 2048,
    publicKeyEncoding: { type: 'spki', format: 'der' },
    privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
  });
  return { privateKeyPem: privateKey, publicKeyDns: `v=DKIM1; k=rsa; p=${publicKey.toString('base64')}` };
}

/** Month-stamped selectors let keys rotate by publishing a new selector before switching. */
export function dkimSelectorFor(date = new Date()): string {
  return `relay${date.getUTCFullYear()}${String(date.getUTCMonth() + 1).padStart(2, '0')}`;
}

import { createHash, createPublicKey, createVerify } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { composeMessage, dkimSelectorFor, generateDkimKeyPair, normalizeMessageId } from './compose.js';

/** Minimal RFC 6376 relaxed/relaxed verifier, independent of nodemailer's signer. */
function verifyDkim(raw: Buffer, publicKeyDns: string): { ok: boolean; bodyOk: boolean; h: string[]; tags: Record<string, string> } {
  const s = raw.toString('latin1');
  const split = s.indexOf('\r\n\r\n');
  const head = s.slice(0, split + 2);
  const body = s.slice(split + 4);
  const fields = head.split(/\r\n(?![ \t])/).filter(Boolean);
  const sigField = fields.find((f) => /^dkim-signature:/i.test(f))!;
  const canonHeader = (f: string) => {
    const i = f.indexOf(':');
    return `${f.slice(0, i).trim().toLowerCase()}:${f.slice(i + 1).replace(/\r\n/g, '').replace(/[ \t]+/g, ' ').trim()}`;
  };
  const tags = Object.fromEntries(
    sigField.slice(sigField.indexOf(':') + 1).replace(/\s+/g, '').split(';').filter(Boolean).map((t) => [t.slice(0, t.indexOf('=')), t.slice(t.indexOf('=') + 1)]),
  );
  const h = tags.h!.split(':').map((x) => x.toLowerCase());

  let cbody = body.split('\r\n').map((l) => l.replace(/[ \t]+/g, ' ').replace(/ $/, '')).join('\r\n').replace(/(\r\n)*$/, '');
  if (cbody) cbody += '\r\n';
  const bodyOk = createHash('sha256').update(cbody, 'latin1').digest('base64') === tags.bh;

  const used = new Map<string, number>();
  let data = '';
  for (const name of h) {
    const matches = fields.filter((f) => f.slice(0, f.indexOf(':')).trim().toLowerCase() === name);
    const n = used.get(name) ?? 0;
    const f = matches[matches.length - 1 - n];
    used.set(name, n + 1);
    if (f) data += canonHeader(f) + '\r\n';
  }
  data += canonHeader(sigField).replace(/b=[^;]*$/, 'b=');
  const p = /p=([^;\s]+)/.exec(publicKeyDns)![1]!;
  const key = createPublicKey({ key: Buffer.from(p, 'base64'), format: 'der', type: 'spki' });
  const ok = createVerify('RSA-SHA256').update(data, 'latin1').verify(key, tags.b!, 'base64');
  return { ok, bodyOk, h, tags };
}

const keys = generateDkimKeyPair();

const base = {
  from: { name: 'Acme Shop', email: 'news@acme.test' },
  to: 'ada@example.com',
  replyTo: 'help@acme.test',
  subject: 'Spring sale — 20% off',
  html: '<p>Hello <a href="https://acme.test">shop</a></p>',
  text: 'Hello shop',
  messageId: 'msg_123',
  relayMessageId: 'msg_123',
  listUnsubscribe: { url: 'https://t.relay.test/u/tok.en', mailto: 'unsub+tok@relay.test' },
  feedbackId: 'camp1:brand1:marketing:relay',
  dkim: { domainName: 'acme.test', keySelector: 'relay202609', privateKey: keys.privateKeyPem },
};

describe('composeMessage', () => {
  it('writes RFC 8058 + correlation headers and a DKIM signature covering them', async () => {
    const { raw, messageId } = await composeMessage(base);
    const s = raw.toString('utf8');
    expect(messageId).toBe('<msg_123@acme.test>');
    expect(s).toMatch(/^DKIM-Signature: /);
    expect(s).toContain('\r\nList-Unsubscribe: <https://t.relay.test/u/tok.en>, <mailto:unsub+tok@relay.test>\r\n');
    expect(s).toContain('\r\nList-Unsubscribe-Post: List-Unsubscribe=One-Click\r\n');
    expect(s).toMatch(/\r\nX-Relay-Message-Id: msg_123\r\n/i);
    expect(s).toContain('\r\nFeedback-ID: camp1:brand1:marketing:relay\r\n');
    expect(s).toContain('\r\nMessage-ID: <msg_123@acme.test>\r\n');

    const v = verifyDkim(raw, keys.publicKeyDns);
    expect(v.tags.d).toBe('acme.test');
    expect(v.tags.s).toBe('relay202609');
    for (const h of ['from', 'to', 'subject', 'date', 'message-id', 'list-unsubscribe', 'list-unsubscribe-post', 'feedback-id', 'x-relay-message-id']) {
      expect(v.h).toContain(h);
    }
    expect(v.bodyOk).toBe(true);
    expect(v.ok).toBe(true);
  });

  it('detects tampering with a signed header', async () => {
    const { raw } = await composeMessage(base);
    const tampered = Buffer.from(raw.toString('latin1').replace('List-Unsubscribe=One-Click', 'List-Unsubscribe=Evil'), 'latin1');
    expect(verifyDkim(tampered, keys.publicKeyDns).ok).toBe(false);
  });

  it('omits list headers for transactional mail and works unsigned', async () => {
    const { raw } = await composeMessage({ ...base, listUnsubscribe: undefined, dkim: undefined, messageId: '<abc@x.test>' });
    const s = raw.toString('utf8');
    expect(s).not.toMatch(/List-Unsubscribe/i);
    expect(s).not.toMatch(/DKIM-Signature/i);
    expect(s).toContain('Message-ID: <abc@x.test>');
  });

  it('rejects header injection', async () => {
    await expect(composeMessage({ ...base, headers: { 'X-A': 'ok\r\nBcc: x@y' } })).rejects.toThrow(/line break/);
    await expect(composeMessage({ ...base, headers: { 'Bad Name': 'v' } })).rejects.toThrow(/Invalid header/);
  });
});

describe('dkim helpers', () => {
  it('generates a DNS-ready RSA key', () => {
    expect(keys.publicKeyDns).toMatch(/^v=DKIM1; k=rsa; p=[A-Za-z0-9+/=]{300,}$/);
    expect(keys.privateKeyPem).toContain('BEGIN PRIVATE KEY');
  });
  it('builds month selectors', () => {
    expect(dkimSelectorFor(new Date('2026-09-25T00:00:00Z'))).toBe('relay202609');
    expect(dkimSelectorFor(new Date('2027-01-01T00:00:00Z'))).toBe('relay202701');
  });
  it('normalizes message ids', () => {
    expect(normalizeMessageId('abc', 'x.test')).toBe('<abc@x.test>');
    expect(normalizeMessageId(' <a@b> ', 'x.test')).toBe('<a@b>');
    expect(() => normalizeMessageId('a b', 'x')).toThrow();
  });
});

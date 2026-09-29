import { createSign, generateKeyPairSync } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { isValidSnsCertUrl, parseArf, parseDsn, parseSesNotification, snsStringToSign, SnsCertUnavailableError, verifySnsSignature } from './feedback.js';

const mail = {
  timestamp: '2026-09-25T10:00:00.000Z',
  source: 'news@acme.test',
  messageId: '0100019abc-ses',
  destination: ['ada@example.com', 'bob@example.com'],
  headers: [{ name: 'X-Relay-Message-Id', value: 'msg_hdr' }],
  tags: { relay_message_id: ['msg_tag'], brand_id: ['b1'] },
};

const sns = (message: unknown, id = 'sns-1') => ({
  Type: 'Notification', MessageId: id, TopicArn: 'arn:aws:sns:us-east-1:123:relay', Timestamp: '2026-09-25T10:00:05.000Z',
  Message: JSON.stringify(message), SignatureVersion: '1', Signature: 'x', SigningCertURL: 'https://sns.us-east-1.amazonaws.com/cert.pem',
});

describe('parseSesNotification', () => {
  it('parses a permanent bounce, one event per recipient', () => {
    const ev = parseSesNotification(sns({
      eventType: 'Bounce', mail,
      bounce: {
        bounceType: 'Permanent', bounceSubType: 'General', timestamp: '2026-09-25T10:00:03.000Z', feedbackId: 'fb', reportingMTA: 'dsn; a.b',
        bouncedRecipients: [
          { emailAddress: 'ada@example.com', action: 'failed', status: '5.1.1', diagnosticCode: 'smtp; 550 5.1.1 user unknown' },
          { emailAddress: 'Bob <BOB@example.com>', action: 'failed', diagnosticCode: 'smtp; 554 4.4.7 Message expired' },
        ],
      },
    }));
    expect(ev).toHaveLength(2);
    expect(ev[0]).toEqual({
      type: 'bounce', externalId: 'sns-1:ada@example.com', providerMessageId: '0100019abc-ses', relayMessageId: 'msg_tag',
      recipient: 'ada@example.com', at: new Date('2026-09-25T10:00:03.000Z'),
      bounce: { enhanced: '5.1.1', smtp: 550, diagnostic: 'smtp; 550 5.1.1 user unknown', providerType: 'Permanent/General' },
    });
    expect(ev[1]).toMatchObject({ recipient: 'bob@example.com', bounce: { enhanced: '4.4.7', smtp: 554 } });
  });

  it('parses a complaint (legacy notificationType) and falls back to header relay id', () => {
    const { tags: _t, ...noTags } = mail;
    const ev = parseSesNotification(JSON.stringify(sns({
      notificationType: 'Complaint', mail: noTags,
      complaint: { complainedRecipients: [{ emailAddress: 'ada@example.com' }], timestamp: '2026-09-25T11:00:00.000Z', complaintFeedbackType: 'abuse' },
    }, 'sns-2')));
    expect(ev).toEqual([{
      type: 'complaint', externalId: 'sns-2:ada@example.com', providerMessageId: '0100019abc-ses', relayMessageId: 'msg_hdr',
      recipient: 'ada@example.com', at: new Date('2026-09-25T11:00:00.000Z'), complaint: { feedbackType: 'abuse' },
    }]);
  });

  it('parses delivery and reject events', () => {
    const d = parseSesNotification(sns({ eventType: 'Delivery', mail, delivery: { timestamp: '2026-09-25T10:00:02.000Z', recipients: ['ada@example.com'], smtpResponse: '250 ok' } }));
    expect(d).toEqual([expect.objectContaining({ type: 'delivered', recipient: 'ada@example.com', externalId: 'sns-1:ada@example.com' })]);
    const r = parseSesNotification(sns({ eventType: 'Reject', mail, reject: { reason: 'Bad content' } }));
    expect(r.map((e) => e.recipient)).toEqual(['ada@example.com', 'bob@example.com']);
    expect(r[0]).toMatchObject({ type: 'reject', bounce: { diagnostic: 'Bad content' } });
  });

  it('ignores confirmations, junk, and unknown types', () => {
    expect(parseSesNotification({ Type: 'SubscriptionConfirmation', SubscribeURL: 'x' })).toEqual([]);
    expect(parseSesNotification('not json')).toEqual([]);
    expect(parseSesNotification(sns({ eventType: 'Open', mail }))).toEqual([]);
  });
});

describe('verifySnsSignature', () => {
  const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
  const pem = publicKey.export({ type: 'spki', format: 'pem' }) as string;
  const signed = (m: Record<string, string>, v: '1' | '2') => {
    const msg = { ...m, SignatureVersion: v, SigningCertURL: 'https://sns.us-east-1.amazonaws.com/SimpleNotificationService-abc.pem' };
    return { ...msg, Signature: createSign(v === '1' ? 'RSA-SHA1' : 'RSA-SHA256').update(snsStringToSign(msg)!).sign(privateKey, 'base64') };
  };
  const note = { Type: 'Notification', MessageId: 'id1', TopicArn: 'arn:t', Subject: 'Hi', Message: '{"a":1}', Timestamp: '2026-09-25T10:00:00Z' };

  it('verifies v1 and v2 Notification and SubscriptionConfirmation', async () => {
    let fetches = 0;
    const fetchCert = async () => { fetches++; return pem; };
    expect(await verifySnsSignature(signed(note, '1'), fetchCert)).toBe(true);
    expect(await verifySnsSignature(signed(note, '2'), fetchCert)).toBe(true);
    const { Subject: _s, ...noSubject } = note;
    expect(await verifySnsSignature(signed(noSubject, '2'), fetchCert)).toBe(true);
    const conf = { Type: 'SubscriptionConfirmation', MessageId: 'id2', Token: 'tok', TopicArn: 'arn:t', Message: 'confirm', SubscribeURL: 'https://sns.us-east-1.amazonaws.com/?Action=ConfirmSubscription', Timestamp: '2026-09-25T10:00:00Z' };
    expect(await verifySnsSignature(signed(conf, '1'), fetchCert)).toBe(true);
    expect(fetches).toBe(1); // cached
  });

  it('rejects tampering, bad cert hosts and unknown versions', async () => {
    const fetchCert = async () => pem;
    const s = signed(note, '2');
    expect(await verifySnsSignature({ ...s, Message: '{"a":2}' }, fetchCert)).toBe(false);
    expect(await verifySnsSignature({ ...s, SigningCertURL: 'https://evil.example.com/sns.us-east-1.amazonaws.com.pem' }, fetchCert)).toBe(false);
    expect(await verifySnsSignature({ ...s, SignatureVersion: '3' }, fetchCert)).toBe(false);
    const other = generateKeyPairSync('rsa', { modulusLength: 2048 }).publicKey.export({ type: 'spki', format: 'pem' }) as string;
    expect(await verifySnsSignature(s, async () => other)).toBe(false);
    // A download failure is not a verdict: it throws so the endpoint can answer 5xx and SNS retries.
    await expect(verifySnsSignature(s, async () => { throw new Error('net'); })).rejects.toBeInstanceOf(SnsCertUnavailableError);
  });

  it('validates cert URLs', () => {
    expect(isValidSnsCertUrl('https://sns.eu-west-1.amazonaws.com/x.pem')).toBe(true);
    expect(isValidSnsCertUrl('https://sns.cn-north-1.amazonaws.com.cn/x.pem')).toBe(true);
    expect(isValidSnsCertUrl('http://sns.eu-west-1.amazonaws.com/x.pem')).toBe(false);
    expect(isValidSnsCertUrl('https://sns.eu-west-1.amazonaws.com.evil.com/x.pem')).toBe(false);
  });
});

const ARF = [
  'From: staff@hotmail.com',
  'To: complaints@relay.test',
  'Subject: complaint about message',
  'MIME-Version: 1.0',
  'Content-Type: multipart/report; report-type=feedback-report;',
  '\tboundary="part1_13d.2e68ed54_boundary"',
  '',
  'This is a MIME message.',
  '',
  '--part1_13d.2e68ed54_boundary',
  'Content-Type: text/plain; charset="US-ASCII"',
  '',
  'This is an email abuse report.',
  '',
  '--part1_13d.2e68ed54_boundary',
  'Content-Type: message/feedback-report',
  '',
  'Feedback-Type: abuse',
  'User-Agent: SomeGenerator/1.0',
  'Version: 1',
  'Original-Mail-From: <bounce+m1@mail.acme.test>',
  'Original-Rcpt-To: <ada@example.com>',
  'Arrival-Date: Thu, 8 Mar 2026 14:00:00 EDT',
  '',
  '--part1_13d.2e68ed54_boundary',
  'Content-Type: message/rfc822',
  'Content-Disposition: inline',
  '',
  'From: <news@acme.test>',
  'To: <redacted@hotmail.com>',
  'Subject: Spring sale',
  'X-Relay-Message-Id: msg_arf',
  'Message-ID: <msg_arf@acme.test>',
  'Date: Thu, 8 Mar 2026 13:00:00 EDT',
  '',
  'Body of the original message',
  '',
  '--part1_13d.2e68ed54_boundary--',
  '',
].join('\r\n');

describe('parseArf', () => {
  it('extracts feedback type, recipient and the relay message id', () => {
    expect(parseArf(ARF)).toEqual({ feedbackType: 'abuse', originalRecipient: 'ada@example.com', relayMessageId: 'msg_arf', originalMessageId: '<msg_arf@acme.test>' });
  });
  it('handles text/rfc822-headers and redacted recipients (JMRP-style)', () => {
    const jmrp = ARF.replace('Original-Rcpt-To: <ada@example.com>\r\n', '').replace('Content-Type: message/rfc822', 'Content-Type: text/rfc822-headers').replace('To: <redacted@hotmail.com>\r\n', '');
    expect(parseArf(jmrp)).toEqual({ feedbackType: 'abuse', relayMessageId: 'msg_arf', originalMessageId: '<msg_arf@acme.test>' });
  });
  it('returns null for a non-ARF message', () => {
    expect(parseArf('Subject: hi\r\n\r\nhello')).toBeNull();
  });
});

const DSN = [
  'From: MAILER-DAEMON@mx.example.com',
  'To: bounce+m1@mail.acme.test',
  'Subject: Undelivered Mail Returned to Sender',
  'MIME-Version: 1.0',
  'Content-Type: multipart/report; report-type=delivery-status; boundary="B1"',
  '',
  '--B1',
  'Content-Type: text/plain',
  '',
  'I am sorry to inform you that your message could not be delivered.',
  '',
  '--B1',
  'Content-Type: message/delivery-status',
  '',
  'Reporting-MTA: dns; mx.example.com',
  'Arrival-Date: Thu, 25 Sep 2026 10:00:00 +0000',
  '',
  'Final-Recipient: rfc822; ada@example.com',
  'Original-Recipient: rfc822;ada@example.com',
  'Action: failed',
  'Status: 5.1.1',
  'Remote-MTA: dns; mx2.example.com',
  'Diagnostic-Code: smtp; 550 5.1.1 <ada@example.com>: Recipient address',
  ' rejected: User unknown',
  '',
  '--B1',
  'Content-Type: text/rfc822-headers',
  '',
  'From: news@acme.test',
  'To: ada@example.com',
  'X-Relay-Message-Id: msg_dsn',
  'Subject: Spring sale',
  '',
  '--B1--',
].join('\r\n');

describe('parseDsn', () => {
  it('extracts recipient, action, status, diagnostic and relay id', () => {
    expect(parseDsn(DSN)).toEqual({
      recipient: 'ada@example.com', action: 'failed', status: '5.1.1',
      diagnostic: '550 5.1.1 <ada@example.com>: Recipient address rejected: User unknown', relayMessageId: 'msg_dsn',
    });
  });
  it('handles base64-encoded original parts', () => {
    const orig = Buffer.from('From: a@b\r\nX-Relay-Message-Id: msg_b64\r\n\r\nhi').toString('base64');
    const b64 = DSN.replace('Content-Type: text/rfc822-headers\r\n\r\nFrom: news@acme.test\r\nTo: ada@example.com\r\nX-Relay-Message-Id: msg_dsn\r\nSubject: Spring sale\r\n',
      `Content-Type: message/rfc822\r\nContent-Transfer-Encoding: base64\r\n\r\n${orig}\r\n`);
    expect(parseDsn(b64)?.relayMessageId).toBe('msg_b64');
  });
  it('returns null for a non-DSN message', () => {
    expect(parseDsn('Subject: hi\r\n\r\nhello')).toBeNull();
  });
});

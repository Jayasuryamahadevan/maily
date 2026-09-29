import { describe, expect, it } from 'vitest';
import type { SendEmailCommand } from '@aws-sdk/client-sesv2';
import { classifySesError, classifySmtpError, createProvider, MemoryProvider, ProviderError, SesProvider, SmtpProvider, type SendRequest } from './providers.js';

const req: SendRequest = { raw: Buffer.from('raw'), from: 'news@acme.test', to: 'ada@example.com', returnPath: 'bounce+m1@mail.acme.test', relayMessageId: 'm1', brandId: 'b1', tags: { kind: 'marketing', 'bad tag!': 'a.b' } };

describe('SmtpProvider', () => {
  it('uses the return path as envelope sender and sends raw bytes', async () => {
    const calls: Record<string, unknown>[] = [];
    const p = new SmtpProvider({ transport: { sendMail: async (o) => { calls.push(o); return { messageId: '<m1@acme.test>' }; } } });
    expect(await p.send(req)).toEqual({ providerMessageId: '<m1@acme.test>' });
    expect(calls[0]).toEqual({ envelope: { from: 'bounce+m1@mail.acme.test', to: 'ada@example.com' }, raw: req.raw });
  });

  it('classifies SMTP failures', async () => {
    const fail = (e: unknown) => new SmtpProvider({ transport: { sendMail: async () => { throw e; } } }).send(req);
    await expect(fail(Object.assign(new Error('try later'), { responseCode: 421 }))).rejects.toMatchObject({ retryable: true, smtpCode: 421, retryAfterMs: 60_000 });
    await expect(fail(Object.assign(new Error('no such user'), { responseCode: 550 }))).rejects.toMatchObject({ retryable: false, smtpCode: 550 });
    await expect(fail(Object.assign(new Error('conn'), { code: 'ECONNREFUSED' }))).rejects.toMatchObject({ retryable: true, ambiguous: false });
    expect(classifySmtpError(Object.assign(new Error('bad'), { code: 'EENVELOPE' })).retryable).toBe(false);
  });

  it('only definite SMTP rejections are retryable; post-hand-off faults are ambiguous', () => {
    const e = (message: string, extra: Record<string, unknown>) => classifySmtpError(Object.assign(new Error(message), extra));
    // Explicit replies to MAIL / RCPT / DATA / end-of-data: the server's verdict.
    expect(e('rcpt', { code: 'EENVELOPE', responseCode: 450, command: 'RCPT TO' })).toMatchObject({ retryable: true, ambiguous: false });
    expect(e('mail', { code: 'EENVELOPE', responseCode: 553, command: 'MAIL FROM' })).toMatchObject({ retryable: false, ambiguous: false });
    expect(e('dot', { code: 'EMESSAGE', responseCode: 554, command: 'DATA' })).toMatchObject({ retryable: false, ambiguous: false });
    // Never connected: nothing can have been delivered.
    expect(e('connect ECONNREFUSED 127.0.0.1:1025', { code: 'ECONNECTION', syscall: 'connect', command: 'CONN' })).toMatchObject({ retryable: true, ambiguous: false });
    expect(e('getaddrinfo ENOTFOUND smtp.x', { code: 'EDNS', command: 'CONN' })).toMatchObject({ retryable: true, ambiguous: false });
    expect(e('Connection timeout', { code: 'ETIMEDOUT', command: 'CONN' })).toMatchObject({ retryable: true, ambiguous: false });
    expect(e('Greeting never received', { code: 'ETIMEDOUT', command: 'CONN' })).toMatchObject({ retryable: true, ambiguous: false });
    // Socket timeout / reset / close with no reply: may have been mid-DATA.
    for (const x of [
      e('Timeout', { code: 'ETIMEDOUT', command: 'CONN' }),
      e('read ECONNRESET', { code: 'ESOCKET', command: 'CONN' }),
      e('Connection closed unexpectedly', { code: 'ECONNECTION', command: 'CONN' }),
      e('Unexpected Response', { code: 'EPROTOCOL', command: 'CONN' }),
      new Error('something else') as never,
    ]) {
      const c = x instanceof ProviderError ? x : classifySmtpError(x);
      expect(c).toMatchObject({ ambiguous: true, retryable: false });
      expect(c.message).toMatch(/^ambiguous: /);
    }
  });
});

describe('SesProvider', () => {
  it('sends raw with configuration set and sanitized tags', async () => {
    const cmds: SendEmailCommand[] = [];
    const p = new SesProvider({ configurationSet: 'relay-default', client: { send: async (c) => { cmds.push(c); return { MessageId: 'ses-1' }; } } });
    expect(await p.send(req)).toEqual({ providerMessageId: 'ses-1' });
    const input = cmds[0]!.input;
    expect(input.Content?.Raw?.Data).toBe(req.raw);
    expect(input.ConfigurationSetName).toBe('relay-default');
    expect(input.Destination?.ToAddresses).toEqual(['ada@example.com']);
    expect(input.EmailTags).toEqual(expect.arrayContaining([
      { Name: 'brand_id', Value: 'b1' }, { Name: 'relay_message_id', Value: 'm1' }, { Name: 'kind', Value: 'marketing' }, { Name: 'bad_tag_', Value: 'a_b' },
    ]));
  });

  it('maps AWS errors to retryable / permanent', () => {
    const aws = (name: string, status?: number) => Object.assign(new Error(name), { name, ...(status ? { $metadata: { httpStatusCode: status } } : {}) });
    expect(classifySesError(aws('TooManyRequestsException', 429)).retryable).toBe(true);
    expect(classifySesError(aws('Throttling', 400)).retryable).toBe(true);
    expect(classifySesError(aws('LimitExceededException', 400)).retryAfterMs).toBe(15 * 60_000);
    expect(classifySesError(aws('MessageRejected', 400))).toMatchObject({ retryable: false, ambiguous: false });
    expect(classifySesError(aws('NotFoundException', 404))).toMatchObject({ retryable: false, ambiguous: false });
    expect(classifySesError(aws('Throttling', 400)).ambiguous).toBe(false);
    // SES may have accepted the message before a 5xx, timeout or reset: never resend.
    expect(classifySesError(aws('InternalFailure', 500))).toMatchObject({ retryable: false, ambiguous: true });
    expect(classifySesError(aws('ServiceUnavailable', 503))).toMatchObject({ retryable: false, ambiguous: true });
    expect(classifySesError(Object.assign(new Error('socket hang up'), { code: 'ECONNRESET' }))).toMatchObject({ retryable: false, ambiguous: true });
    expect(classifySesError(aws('TimeoutError'))).toMatchObject({ retryable: false, ambiguous: true });
    // DNS / refused before any request was sent: definite, retry.
    expect(classifySesError(Object.assign(new Error('getaddrinfo ENOTFOUND email.x'), { code: 'ENOTFOUND', syscall: 'getaddrinfo' }))).toMatchObject({ retryable: true, ambiguous: false });
  });

  it('treats a response without MessageId as ambiguous', async () => {
    const p = new SesProvider({ client: { send: async () => ({}) } });
    await expect(p.send(req)).rejects.toMatchObject({ ambiguous: true, retryable: false });
  });

  it('ignores the VERP return path (SES owns the envelope MAIL FROM)', async () => {
    const cmds: SendEmailCommand[] = [];
    const p = new SesProvider({ client: { send: async (c) => { cmds.push(c); return { MessageId: 'ses-2' }; } } });
    await p.send(req);
    expect(JSON.stringify(cmds[0]!.input)).not.toContain('bounce+m1');
  });
});

describe('MemoryProvider', () => {
  it('records sends and can be told to fail', async () => {
    const p = new MemoryProvider();
    p.failNext(new ProviderError('boom', true));
    await expect(p.send(req)).rejects.toThrow('boom');
    expect((await p.send(req)).providerMessageId).toBe('mem-1');
    p.failWhen((r) => (r.to.endsWith('@blocked.test') ? new ProviderError('rejected', false) : null));
    await expect(p.send({ ...req, to: 'x@blocked.test' })).rejects.toMatchObject({ retryable: false });
    expect(p.sent).toHaveLength(1);
  });
});

describe('createProvider', () => {
  it('builds each provider', () => {
    expect(createProvider({ MAIL_PROVIDER: 'log' }).name).toBe('log');
    expect(createProvider({ MAIL_PROVIDER: 'smtp', SMTP_HOST: 'localhost', SMTP_PORT: '1025' }).name).toBe('smtp');
    expect(createProvider({ MAIL_PROVIDER: 'ses', AWS_REGION: 'us-east-1' }).name).toBe('ses');
    expect(() => createProvider({ MAIL_PROVIDER: 'nope' as 'log' })).toThrow();
  });
});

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
    await expect(fail(Object.assign(new Error('conn'), { code: 'ECONNREFUSED' }))).rejects.toMatchObject({ retryable: true });
    expect(classifySmtpError(Object.assign(new Error('bad'), { code: 'EENVELOPE' })).retryable).toBe(false);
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
    expect(classifySesError(aws('InternalFailure', 500)).retryable).toBe(true);
    expect(classifySesError(aws('MessageRejected', 400)).retryable).toBe(false);
    expect(classifySesError(aws('NotFoundException', 404)).retryable).toBe(false);
    expect(classifySesError(aws('ECONNRESET')).retryable).toBe(true);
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

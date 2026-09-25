/**
 * Pluggable sending providers. All take an already-composed, DKIM-signed raw message so the
 * bytes the recipient verifies are exactly the bytes we signed, whatever the transport.
 */
import { createTransport } from 'nodemailer';
import { SESv2Client, SendEmailCommand } from '@aws-sdk/client-sesv2';

export interface SendRequest {
  raw: Buffer;
  from: string;
  to: string;
  returnPath?: string;
  relayMessageId: string;
  brandId: string;
  configurationSet?: string;
  tags?: Record<string, string>;
}

export interface SendResult { providerMessageId: string }

export interface MailProvider {
  readonly name: string;
  send(r: SendRequest): Promise<SendResult>;
}

/**
 * `retryable` tells the worker whether to requeue with backoff (throttle, outage, network)
 * or record a permanent failure (recipient/content/account rejection).
 */
export class ProviderError extends Error {
  constructor(
    message: string,
    public readonly retryable: boolean,
    public readonly retryAfterMs?: number,
    public readonly smtpCode?: number,
  ) {
    super(message);
    this.name = 'ProviderError';
  }
}

const NETWORK_CODES = new Set(['ECONNECTION', 'ETIMEDOUT', 'ECONNRESET', 'ECONNREFUSED', 'ESOCKET', 'EDNS', 'ENOTFOUND', 'EAI_AGAIN', 'EPIPE', 'ETLS', 'EPROTOCOL']);

/** SMTP semantics: 4xx replies are transient (retry), 5xx are permanent. */
export function classifySmtpError(e: unknown): ProviderError {
  if (e instanceof ProviderError) return e;
  const err = e as { message?: string; code?: string; responseCode?: number };
  const msg = err.message ?? String(e);
  const code = err.responseCode;
  if (typeof code === 'number') {
    if (code >= 400 && code < 500) return new ProviderError(msg, true, code === 421 || code === 451 ? 60_000 : undefined, code);
    if (code >= 500) return new ProviderError(msg, false, undefined, code);
  }
  if (err.code && NETWORK_CODES.has(err.code)) return new ProviderError(msg, true);
  // Unknown failure before any SMTP reply: safer to retry than to drop the message.
  return new ProviderError(msg, err.code !== 'EENVELOPE' && err.code !== 'EMESSAGE');
}

interface SmtpTransportLike { sendMail(o: Record<string, unknown>): Promise<{ messageId?: string; response?: string }> }

export class SmtpProvider implements MailProvider {
  readonly name = 'smtp';
  private transport: SmtpTransportLike;
  constructor(opts: { host: string; port?: number; secure?: boolean; user?: string; pass?: string } | { transport: SmtpTransportLike }) {
    this.transport = 'transport' in opts
      ? opts.transport
      : createTransport({
          host: opts.host,
          port: opts.port ?? 587,
          secure: opts.secure ?? false,
          ...(opts.user ? { auth: { user: opts.user, pass: opts.pass ?? '' } } : {}),
        });
  }

  async send(r: SendRequest): Promise<SendResult> {
    try {
      const info = await this.transport.sendMail({ envelope: { from: r.returnPath ?? r.from, to: r.to }, raw: r.raw });
      return { providerMessageId: info.messageId ?? r.relayMessageId };
    } catch (e) {
      throw classifySmtpError(e);
    }
  }
}

const SES_RETRYABLE = new Set(['Throttling', 'ThrottlingException', 'TooManyRequestsException', 'LimitExceededException', 'ServiceUnavailable', 'InternalFailure', 'RequestTimeout', 'TimeoutError']);

/** HTTP semantics: throttling / 5xx / network are retryable; other 4xx are permanent rejections. */
export function classifySesError(e: unknown): ProviderError {
  if (e instanceof ProviderError) return e;
  const err = e as { name?: string; message?: string; $metadata?: { httpStatusCode?: number }; $retryable?: { throttling?: boolean } };
  const msg = `${err.name ?? 'Error'}: ${err.message ?? String(e)}`;
  const status = err.$metadata?.httpStatusCode;
  if (err.$retryable?.throttling || SES_RETRYABLE.has(err.name ?? '') || status === 429) {
    // Daily quota exhaustion won't clear in seconds; back off longer than a rate throttle.
    return new ProviderError(msg, true, err.name === 'LimitExceededException' ? 15 * 60_000 : 1_000);
  }
  if (status !== undefined && status >= 500) return new ProviderError(msg, true);
  if (status === undefined) return new ProviderError(msg, true); // no response at all: network
  return new ProviderError(msg, false);
}

/** SES tag names/values allow only ASCII letters, digits, '_' and '-' (max 256). */
const sesTag = (s: string) => s.replace(/[^A-Za-z0-9_-]/g, '_').slice(0, 256);

interface SesClientLike { send(cmd: SendEmailCommand): Promise<{ MessageId?: string }> }

export class SesProvider implements MailProvider {
  readonly name = 'ses';
  private client: SesClientLike;
  constructor(private readonly opts: { region?: string; configurationSet?: string; client?: SesClientLike } = {}) {
    this.client = opts.client ?? new SESv2Client(opts.region ? { region: opts.region } : {});
  }

  async send(r: SendRequest): Promise<SendResult> {
    const tags = { ...r.tags, brand_id: r.brandId, relay_message_id: r.relayMessageId };
    const cs = r.configurationSet ?? this.opts.configurationSet;
    const cmd = new SendEmailCommand({
      FromEmailAddress: r.from,
      Destination: { ToAddresses: [r.to] },
      Content: { Raw: { Data: r.raw } },
      ...(cs ? { ConfigurationSetName: cs } : {}),
      EmailTags: Object.entries(tags).map(([Name, Value]) => ({ Name: sesTag(Name), Value: sesTag(Value) })),
    });
    let out: { MessageId?: string };
    try {
      out = await this.client.send(cmd);
    } catch (e) {
      throw classifySesError(e);
    }
    if (!out.MessageId) throw new ProviderError('SES returned no MessageId', true);
    return { providerMessageId: out.MessageId };
  }
}

/** In-memory provider for tests and local dev. Never touches the network. */
export class MemoryProvider implements MailProvider {
  readonly sent: SendRequest[] = [];
  private failures: (ProviderError | ((r: SendRequest) => ProviderError | null))[] = [];
  private seq = 0;
  constructor(readonly name = 'memory', private readonly log?: (line: string) => void) {}

  /** Queue a failure for the next send, or a predicate checked on every send. */
  failNext(err: ProviderError = new ProviderError('simulated failure', true)): this {
    this.failures.push(err);
    return this;
  }
  failWhen(fn: (r: SendRequest) => ProviderError | null): this {
    this.failures.push(fn);
    return this;
  }

  async send(r: SendRequest): Promise<SendResult> {
    for (let i = 0; i < this.failures.length; i++) {
      const f = this.failures[i]!;
      if (f instanceof ProviderError) { this.failures.splice(i, 1); throw f; }
      const err = f(r);
      if (err) throw err;
    }
    this.sent.push(r);
    const providerMessageId = `mem-${++this.seq}`;
    this.log?.(`[mail:${this.name}] ${providerMessageId} ${r.from} -> ${r.to} (${r.raw.length} bytes, relay=${r.relayMessageId})`);
    return { providerMessageId };
  }

  clear() { this.sent.length = 0; this.failures = []; }
}

export interface ProviderEnv {
  MAIL_PROVIDER: 'smtp' | 'ses' | 'log';
  SMTP_HOST?: string;
  SMTP_PORT?: string | number;
  SMTP_SECURE?: string | boolean;
  SMTP_USER?: string;
  SMTP_PASS?: string;
  AWS_REGION?: string;
  SES_CONFIGURATION_SET?: string;
}

export function createProvider(env: ProviderEnv): MailProvider {
  switch (env.MAIL_PROVIDER) {
    case 'smtp':
      return new SmtpProvider({
        host: env.SMTP_HOST ?? 'localhost',
        port: env.SMTP_PORT !== undefined ? Number(env.SMTP_PORT) : 1025,
        secure: env.SMTP_SECURE === true || env.SMTP_SECURE === 'true' || env.SMTP_SECURE === '1',
        ...(env.SMTP_USER ? { user: env.SMTP_USER, pass: env.SMTP_PASS ?? '' } : {}),
      });
    case 'ses':
      return new SesProvider({
        ...(env.AWS_REGION ? { region: env.AWS_REGION } : {}),
        ...(env.SES_CONFIGURATION_SET ? { configurationSet: env.SES_CONFIGURATION_SET } : {}),
      });
    case 'log':
      return new MemoryProvider('log', (l) => console.log(l));
    default:
      throw new Error(`Unknown MAIL_PROVIDER: ${String((env as { MAIL_PROVIDER: unknown }).MAIL_PROVIDER)}`);
  }
}

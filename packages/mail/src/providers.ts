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
 * Provider failure semantics. The worker needs to know one thing above all: did the provider
 * possibly accept the message?
 *
 * - `ambiguous: false` — a DEFINITE rejection: the provider answered and refused, or we never
 *   reached it. Nothing was accepted, so the reserved capacity is released and, if `retryable`
 *   (throttle / transient 4xx / connect failure), the message is requeued with backoff.
 * - `ambiguous: true` — the hand-off may have succeeded (timeout or reset after the request was
 *   sent, 5xx after upload, success without a message id, unknown error). The worker records
 *   the message as failed-ambiguous, keeps the capacity reserved, and NEVER resends: marketing
 *   mail is at-most-once, and a duplicate is worse than a rare miss.
 */
export class ProviderError extends Error {
  constructor(
    message: string,
    public readonly retryable: boolean,
    public readonly retryAfterMs?: number,
    public readonly smtpCode?: number,
    public readonly ambiguous = false,
  ) {
    super(message);
    this.name = 'ProviderError';
  }

  /** The provider may have accepted the message: record it, never retry it. */
  static ambiguous(message: string, smtpCode?: number): ProviderError {
    return new ProviderError(`ambiguous: ${message}`, false, undefined, smtpCode, true);
  }
}

type NetErr = { message?: string; code?: string; syscall?: string; responseCode?: number; command?: string };

/**
 * True when the error proves no connection to the provider was ever established (DNS failure,
 * connection refused, connect timeout), so no byte of the message can have been delivered.
 * nodemailer rewrites `code` to ECONNECTION/EDNS but keeps the socket's `syscall` and message.
 */
function neverConnected(err: NetErr): boolean {
  if (err.syscall === 'connect' || err.syscall === 'getaddrinfo' || err.syscall === 'queryA' || err.syscall === 'queryAaaa') return true;
  if (err.code === 'EDNS' || err.code === 'ECONNREFUSED' || err.code === 'ENOTFOUND' || err.code === 'EAI_AGAIN') return true;
  return /\b(ECONNREFUSED|ENOTFOUND|EAI_AGAIN)\b|^Connection timeout\b|^Greeting never received\b/.test(err.message ?? '');
}

/**
 * SMTP semantics. Any numeric reply is the server's explicit verdict, whether to MAIL, RCPT, DATA
 * or the end-of-data dot: 4xx = transient rejection (retry), 5xx = permanent rejection. Failures
 * before the envelope (DNS, refused, connect/greeting timeout, TLS/EHLO/AUTH setup, local envelope
 * validation) are definite too. A timeout, reset or closed socket with no reply is ambiguous:
 * nodemailer reports those as command 'CONN' whatever the phase, so it may have been mid-DATA.
 */
export function classifySmtpError(e: unknown): ProviderError {
  if (e instanceof ProviderError) return e;
  const err = e as NetErr;
  const msg = err.message ?? String(e);
  const code = err.responseCode;
  if (typeof code === 'number' && code >= 400) {
    if (code < 500) return new ProviderError(msg, true, code === 421 || code === 451 ? 60_000 : undefined, code);
    return new ProviderError(msg, false, undefined, code);
  }
  if (neverConnected(err)) return new ProviderError(msg, true);
  // Session setup before any envelope command: nothing handed over yet.
  if (err.code === 'ETLS' || err.code === 'EAUTH' || (err.code === 'EPROTOCOL' && /^(EHLO|HELO|LHLO|STARTTLS)$/.test(err.command ?? ''))) {
    return new ProviderError(msg, true);
  }
  // nodemailer's own validation (bad address, empty/oversized message) fails before sending.
  if ((err.code === 'EENVELOPE' || err.code === 'EMESSAGE' || err.code === 'EREQUIRETLS') && typeof code !== 'number') {
    return new ProviderError(msg, false);
  }
  return ProviderError.ambiguous(msg);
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
          // Bounded well inside the worker's 15-minute 'sending' lease (nodemailer's default
          // socket timeout is 10 minutes), so a stalled hand-off resolves as ambiguous promptly.
          connectionTimeout: 30_000,
          greetingTimeout: 30_000,
          socketTimeout: 120_000,
          ...(opts.user ? { auth: { user: opts.user, pass: opts.pass ?? '' } } : {}),
        });
  }

  async send(r: SendRequest): Promise<SendResult> {
    let info: { messageId?: string };
    try {
      info = await this.transport.sendMail({ envelope: { from: r.returnPath ?? r.from, to: r.to }, raw: r.raw });
    } catch (e) {
      throw classifySmtpError(e);
    }
    // Raw sends keep our own Message-ID; nodemailer echoes it back. Fall back to Relay's id.
    return { providerMessageId: info.messageId ?? r.relayMessageId };
  }
}

const SES_THROTTLE = new Set(['Throttling', 'ThrottlingException', 'TooManyRequestsException', 'LimitExceededException']);

/**
 * HTTP semantics, strict about proof of rejection:
 * - a 4xx response is SES refusing the request (throttling/quota → retry with backoff; anything
 *   else, e.g. MessageRejected or an unverified identity → permanent);
 * - DNS / connection-refused before any request was sent → retry;
 * - everything else — 5xx (SES may have queued the message before failing), timeouts, resets,
 *   unknown errors — is ambiguous.
 */
export function classifySesError(e: unknown): ProviderError {
  if (e instanceof ProviderError) return e;
  const err = e as NetErr & { name?: string; $metadata?: { httpStatusCode?: number } };
  const msg = `${err.name ?? 'Error'}: ${err.message ?? String(e)}`;
  const status = err.$metadata?.httpStatusCode;
  if (typeof status === 'number' && status >= 400 && status < 500) {
    if (status === 429 || SES_THROTTLE.has(err.name ?? '')) {
      // Daily quota exhaustion won't clear in seconds; back off longer than a rate throttle.
      return new ProviderError(msg, true, err.name === 'LimitExceededException' ? 15 * 60_000 : 1_000);
    }
    return new ProviderError(msg, false);
  }
  if (status === undefined && neverConnected(err)) return new ProviderError(msg, true);
  return ProviderError.ambiguous(msg);
}

/** SES tag names/values allow only ASCII letters, digits, '_' and '-' (max 256). */
const sesTag = (s: string) => s.replace(/[^A-Za-z0-9_-]/g, '_').slice(0, 256);

interface SesClientLike { send(cmd: SendEmailCommand): Promise<{ MessageId?: string }> }

export class SesProvider implements MailProvider {
  readonly name = 'ses';
  private client: SesClientLike;
  constructor(private readonly opts: { region?: string; configurationSet?: string; client?: SesClientLike } = {}) {
    this.client = opts.client ?? new SESv2Client({
      ...(opts.region ? { region: opts.region } : {}),
      // No SDK-level retries. The SDK retries 5xx and timeouts, i.e. exactly the cases where SES
      // may already have accepted the message, which would turn one send into two. Throttling is
      // retried by the durable queue instead (definite rejection → capacity released → backoff).
      maxAttempts: 1,
      requestHandler: { connectionTimeout: 5_000, requestTimeout: 30_000 },
    });
  }

  /**
   * `r.returnPath` is deliberately ignored. SES sets the envelope MAIL FROM itself — the
   * identity's custom MAIL FROM domain (our `return_path_domain`, SPF-aligned with the From
   * domain) — and processes bounces there, reporting them via SNS. Feedback is correlated by the
   * `relay_message_id` tag / X-Relay-Message-Id header and the SES MessageId, not by VERP; the
   * worker therefore does not build a VERP address under SES. The raw bytes (and their DKIM
   * signature) are passed through untouched.
   */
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
    // A 2xx without a MessageId: SES most likely accepted it. Never resend.
    if (!out.MessageId) throw ProviderError.ambiguous('SES returned no MessageId');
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

/**
 * DB-backed tests for the send pipeline's exclusivity and accounting guarantees: exclusive claim,
 * at-most-once hand-off under concurrency, ambiguous vs definite provider failures, accounting
 * completed after a post-acceptance fault, in-flight smart sending, and deferred-retry jobs.
 */
import { generateKeyPairSync, randomUUID } from 'node:crypto';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { LocalKeyProvider, seal } from '@relay/core';
import { Db, one, type Tx } from '@relay/db';
import { ProviderError, type MailProvider, type SendRequest } from '@relay/mail';
import { enqueueDeferredRetries, retryDeferred } from './campaigns.js';
import { processSesFeedback } from './feedback.js';
import { sendMessage, type SendSpec } from './send.js';
import type { Ctx } from './context.js';

const HOST = process.env.RELAY_TEST_PG ?? '127.0.0.1:5433';
const worker = new Db(`postgres://relay_worker:relay_worker@${HOST}/relay`, 12);
const owner = new Db(`postgres://relay_owner:relay_owner@${HOST}/relay`, 2);
const keys = new LocalKeyProvider('AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=');
const orgId = randomUUID();
const brandId = randomUUID();
const tag = brandId.slice(0, 8);
const domain = `send-${tag}.example.test`;
let templateId: string;

/** Stub provider: counts hand-offs, can delay (to force overlap) or fail per call. */
class StubProvider implements MailProvider {
  readonly name = 'stub';
  calls: SendRequest[] = [];
  delayMs = 0;
  failWith: ((r: SendRequest) => Error | null) | null = null;
  onAccept: (() => void) | null = null;
  async send(r: SendRequest) {
    this.calls.push(r);
    if (this.delayMs) await new Promise((res) => setTimeout(res, this.delayMs));
    const err = this.failWith?.(r);
    if (err) throw err;
    this.onAccept?.();
    return { providerMessageId: `stub-${this.calls.length}-${randomUUID().slice(0, 8)}` };
  }
}
const mail = new StubProvider();

/** A Db-shaped wrapper whose Nth transaction (after arming) fails, to simulate a DB fault. */
let failTxAfterArm: number | null = null;
let txSinceArm = 0;
const flakyDb = {
  pool: worker.pool,
  query: worker.query.bind(worker),
  end: () => Promise.resolve(),
  brand: worker.brand.bind(worker),
  tx<T>(fn: (tx: Tx) => Promise<T>): Promise<T> {
    if (failTxAfterArm !== null && ++txSinceArm === failTxAfterArm) {
      failTxAfterArm = null;
      return Promise.reject(new Error('simulated database fault'));
    }
    return worker.tx(fn);
  },
} as unknown as Db;

const ctx = {
  cfg: {
    signingKey: 'integration-signing-key', trackingUrl: 'http://localhost:4000', webUrl: 'http://localhost:3000', feedbackIdSender: 'relay',
    mail: { MAIL_PROVIDER: 'smtp' }, platformDailySendLimit: 1_000_000, defaultBrandDailySendLimit: 10_000, maxBrandDailySendLimit: 50_000,
  },
  db: flakyDb, mail, keys, now: () => new Date(),
  log: { info() {}, warn() {}, error() {}, debug() {} },
} as unknown as Ctx;

const today = () => new Date().toISOString().slice(0, 10);
const reserved = async () =>
  (await one(owner.pool, `SELECT reserved FROM daily_send_capacity WHERE scope = $1 AND day = $2`, [`brand:${brandId}`, today()]))?.reserved ?? 0;

async function newProfile(): Promise<string> {
  return (await one(owner.pool, `INSERT INTO profiles (brand_id, email, email_consent) VALUES ($1,$2,'subscribed') RETURNING id`,
    [brandId, `p-${randomUUID().slice(0, 8)}@example.test`]))!.id;
}

const spec = (profileId: string, over: Partial<SendSpec> = {}): SendSpec => ({
  brandId, profileId, kind: 'marketing', templateId, subject: 'Hello', smartSendingHours: 0, holdout: false,
  idempotencyKey: `k:${randomUUID()}`, source: {}, ...over,
});

beforeAll(async () => {
  const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048, privateKeyEncoding: { type: 'pkcs8', format: 'pem' }, publicKeyEncoding: { type: 'spki', format: 'pem' } });
  await owner.query(`INSERT INTO organizations (id, name) VALUES ($1, 'Send pipeline test')`, [orgId]);
  await owner.query(
    `INSERT INTO brands (id, org_id, name, slug, postal_address, default_from_name, default_from_email, review_status, send_status)
     VALUES ($1,$2,'Send test',$3,'1 Main Street','Send',$4,'approved','active')`, [brandId, orgId, `send-${tag}`, `news@${domain}`]);
  await owner.query(
    `INSERT INTO sending_domains (brand_id, domain, dkim_selector, dkim_private_key_sealed, dkim_public_key, status, last_check, warmup_started_at, return_path_domain)
     VALUES ($1,$2,'relay',$3,'p=test','verified','{"dmarcPresent":true}', now(), $4)`, [brandId, domain, await seal(keys, privateKey), `bounce.${domain}`]);
  templateId = (await one(owner.pool, `INSERT INTO templates (brand_id, name, format, source) VALUES ($1,'T','html',$2) RETURNING id`,
    [brandId, '<html><body><p>Hi {{ profile.first_name | default: "there" }}, a short but sufficiently long message body for linting.</p><p>{{ brand.postal_address }}</p><a href="{{ unsubscribe_url }}">Unsubscribe</a></body></html>']))!.id;
});

beforeEach(() => {
  mail.calls = []; mail.delayMs = 0; mail.failWith = null; mail.onAccept = null;
  failTxAfterArm = null; txSinceArm = 0;
});

afterAll(async () => {
  await owner.tx(async (tx) => {
    await tx.query(`SELECT set_config('relay.allow_erasure', 'on', true)`);
    await tx.query(`DELETE FROM jobs WHERE brand_id = $1`, [brandId]);
    await tx.query(`DELETE FROM inbound_webhooks WHERE external_id LIKE $1`, [`test-${tag}-%`]);
    await tx.query(`DELETE FROM events WHERE brand_id = $1`, [brandId]);
    await tx.query(`DELETE FROM billing_usage WHERE brand_id = $1`, [brandId]);
    await tx.query(`DELETE FROM deliverability_daily WHERE brand_id = $1`, [brandId]);
    await tx.query(`DELETE FROM daily_send_capacity WHERE scope = $1`, [`brand:${brandId}`]);
    await tx.query(`DELETE FROM audit_log WHERE brand_id = $1`, [brandId]);
    await tx.query(`DELETE FROM organizations WHERE id = $1`, [orgId]);
  });
  await Promise.all([owner.end(), worker.end()]);
});

describe('sendMessage exclusivity', () => {
  it('concurrent callers with one idempotency key: exactly one hand-off and one capacity reservation', async () => {
    const p = await newProfile();
    const s = spec(p);
    mail.delayMs = 150; // hold the winner inside the provider while the others arrive
    const before = await reserved();
    const outcomes = await Promise.all(Array.from({ length: 6 }, () => sendMessage(ctx, s)));
    expect(mail.calls).toHaveLength(1);
    expect(outcomes.filter((o) => o.outcome === 'sent')).toHaveLength(1);
    expect(outcomes.filter((o) => o.outcome === 'duplicate')).toHaveLength(5);
    expect(new Set(outcomes.map((o) => o.messageId)).size).toBe(1);
    expect(await reserved()).toBe(before + 1);
    const row = await one(owner.pool, `SELECT status, claim_token, accounting_pending FROM messages WHERE brand_id = $1 AND idempotency_key = $2`, [brandId, s.idempotencyKey]);
    expect(row).toMatchObject({ status: 'sent', claim_token: null, accounting_pending: false });
    // And later retries are no-ops.
    expect((await sendMessage(ctx, s)).outcome).toBe('duplicate');
    expect(mail.calls).toHaveLength(1);
  });

  it('a live claim held by another caller wins; an expired one can be taken over', async () => {
    const p = await newProfile();
    const s = spec(p);
    const other = randomUUID();
    await owner.query(
      `INSERT INTO messages (brand_id, profile_id, kind, template_id, idempotency_key, status, decision, claim_token, claimed_until)
       VALUES ($1,$2,'marketing',$3,$4,'queued','{}',$5, now() + interval '5 minutes')`, [brandId, p, templateId, s.idempotencyKey, other]);
    expect(await sendMessage(ctx, s)).toMatchObject({ outcome: 'duplicate' });
    expect(mail.calls).toHaveLength(0);
    await owner.query(`UPDATE messages SET claimed_until = now() - interval '1 second' WHERE brand_id = $1 AND idempotency_key = $2`, [brandId, s.idempotencyKey]);
    expect(await sendMessage(ctx, s)).toMatchObject({ outcome: 'sent' });
    expect(mail.calls).toHaveLength(1);
  });

  it("'sending' is never resent: in flight → duplicate, expired lease → failed ambiguous", async () => {
    const p = await newProfile();
    const s = spec(p);
    await owner.query(
      `INSERT INTO messages (brand_id, profile_id, kind, template_id, idempotency_key, status, decision, claim_token, claimed_until)
       VALUES ($1,$2,'marketing',$3,$4,'sending','{}',$5, now() + interval '10 minutes')`, [brandId, p, templateId, s.idempotencyKey, randomUUID()]);
    expect(await sendMessage(ctx, s)).toMatchObject({ outcome: 'duplicate', reason: 'in_flight' });
    await owner.query(`UPDATE messages SET claimed_until = now() - interval '1 second' WHERE brand_id = $1 AND idempotency_key = $2`, [brandId, s.idempotencyKey]);
    expect(await sendMessage(ctx, s)).toMatchObject({ outcome: 'failed', reason: 'ambiguous_after_crash' });
    expect(mail.calls).toHaveLength(0);
  });

  it('smart sending counts in-flight messages: concurrent campaign + flow to one profile send once', async () => {
    const p = await newProfile();
    mail.delayMs = 150;
    const [a, b] = await Promise.all([
      sendMessage(ctx, spec(p, { smartSendingHours: 16, source: { campaignId: null } })),
      sendMessage(ctx, spec(p, { smartSendingHours: 16 })),
    ]);
    expect(mail.calls).toHaveLength(1);
    expect([a.outcome, b.outcome].sort()).toEqual(['sent', 'skipped']);
    const skipped = [a, b].find((o) => o.outcome === 'skipped')!;
    expect(skipped.reason).toBe('smart_sending');
  });
});

describe('provider failure semantics', () => {
  it('ambiguous failure: recorded failed, capacity kept, never resent', async () => {
    const p = await newProfile();
    const s = spec(p);
    mail.failWith = () => ProviderError.ambiguous('socket timeout after DATA');
    const before = await reserved();
    expect(await sendMessage(ctx, s)).toMatchObject({ outcome: 'failed', reason: 'ambiguous_provider_response' });
    expect(await reserved()).toBe(before + 1);
    const row = await one(owner.pool, `SELECT status, error FROM messages WHERE brand_id = $1 AND idempotency_key = $2`, [brandId, s.idempotencyKey]);
    expect(row!.status).toBe('failed');
    expect(row!.error).toMatch(/^ambiguous: /);
    mail.failWith = null;
    expect((await sendMessage(ctx, s)).outcome).toBe('duplicate');
    expect(mail.calls).toHaveLength(1);
  });

  it('an unexpected (non-provider) error during hand-off is treated as ambiguous', async () => {
    const p = await newProfile();
    mail.failWith = () => new TypeError('boom');
    const before = await reserved();
    expect(await sendMessage(ctx, spec(p))).toMatchObject({ outcome: 'failed', reason: 'ambiguous_provider_response' });
    expect(await reserved()).toBe(before + 1);
  });

  it('definite transient rejection: requeued, capacity released, retry sends', async () => {
    const p = await newProfile();
    const s = spec(p);
    mail.failWith = () => new ProviderError('421 try later', true, 60_000, 421);
    const before = await reserved();
    await expect(sendMessage(ctx, s)).rejects.toMatchObject({ retryable: true });
    expect(await reserved()).toBe(before);
    expect((await one(owner.pool, `SELECT status, claim_token FROM messages WHERE brand_id = $1 AND idempotency_key = $2`, [brandId, s.idempotencyKey]))).toMatchObject({ status: 'queued', claim_token: null });
    mail.failWith = null;
    expect((await sendMessage(ctx, s)).outcome).toBe('sent');
    expect(await reserved()).toBe(before + 1);
  });

  it('definite permanent rejection: failed, capacity released', async () => {
    const p = await newProfile();
    mail.failWith = () => new ProviderError('550 no such user', false, undefined, 550);
    const before = await reserved();
    expect(await sendMessage(ctx, spec(p))).toMatchObject({ outcome: 'failed' });
    expect(await reserved()).toBe(before);
  });
});

describe('accounting after provider acceptance', () => {
  it('a DB fault after acceptance keeps the row sent; the retry completes accounting exactly once', async () => {
    const p = await newProfile();
    const s = spec(p);
    const sentBefore = (await one(owner.pool, `SELECT COALESCE(sum(sent),0)::int AS n FROM deliverability_daily WHERE brand_id = $1 AND provider = 'all'`, [brandId]))!.n;
    // Transactions after acceptance: #1 records 'sent' (+ billing), #2 is the accounting write.
    mail.onAccept = () => { failTxAfterArm = 2; txSinceArm = 0; };
    await expect(sendMessage(ctx, s)).rejects.toThrow('simulated database fault');
    const row = await one(owner.pool, `SELECT id, status, provider_message_id, accounting_pending FROM messages WHERE brand_id = $1 AND idempotency_key = $2`, [brandId, s.idempotencyKey]);
    expect(row).toMatchObject({ status: 'sent', accounting_pending: true });
    expect(row!.provider_message_id).toMatch(/^stub-/);
    expect(await one(owner.pool, `SELECT 1 FROM billing_usage WHERE brand_id = $1 AND profile_id = $2`, [brandId, p])).not.toBeNull();

    mail.onAccept = null;
    expect(await sendMessage(ctx, s)).toMatchObject({ outcome: 'duplicate', reason: 'accounting_completed' });
    expect(await sendMessage(ctx, s)).toMatchObject({ outcome: 'duplicate' });
    expect(mail.calls).toHaveLength(1);
    const sentAfter = (await one(owner.pool, `SELECT COALESCE(sum(sent),0)::int AS n FROM deliverability_daily WHERE brand_id = $1 AND provider = 'all'`, [brandId]))!.n;
    expect(sentAfter).toBe(sentBefore + 1);
    const ev = await one(owner.pool, `SELECT count(*)::int AS n FROM events WHERE brand_id = $1 AND message_id = $2 AND metric = 'Received Email'`, [brandId, row!.id]);
    expect(ev!.n).toBe(1);
  });
});

describe('deferred campaign retries', () => {
  it('scheduler enqueues one deduplicated job per campaign; the job is brand-constrained and sends', async () => {
    const p = await newProfile();
    const c = (await one(owner.pool,
      `INSERT INTO campaigns (brand_id, name, status, template_id, subject, smart_sending_hours) VALUES ($1,'Deferred','sending',$2,'Hi',0) RETURNING id`,
      [brandId, templateId]))!.id;
    await owner.query(
      `INSERT INTO messages (brand_id, profile_id, kind, campaign_id, template_id, idempotency_key, status, decision, deferred_until)
       VALUES ($1,$2,'marketing',$3,$4,$5,'deferred','{}', now() - interval '1 minute')`, [brandId, p, c, templateId, `camp:${c}:${p}`]);
    await enqueueDeferredRetries(ctx);
    await enqueueDeferredRetries(ctx); // a second replica's tick
    const jobs = await owner.query(`SELECT brand_id, payload, lane FROM jobs WHERE kind = 'campaign.retry_deferred' AND payload->>'campaignId' = $1 AND status = 'queued'`, [c]);
    expect(jobs.rows).toEqual([{ brand_id: brandId, payload: { campaignId: c }, lane: 'bulk' }]);

    expect(await retryDeferred(ctx, randomUUID(), c)).toBe(0); // wrong brand: nothing
    expect(mail.calls).toHaveLength(0);
    expect(await retryDeferred(ctx, brandId, c)).toBe(1);
    expect(mail.calls).toHaveLength(1);
    expect((await one(owner.pool, `SELECT status FROM messages WHERE brand_id = $1 AND campaign_id = $2`, [brandId, c]))!.status).toBe('sent');
  });
});

describe('SES feedback', () => {
  it('a malformed relay_message_id is not a poison pill: the webhook is processed with a note', async () => {
    const payload = {
      eventType: 'Bounce',
      mail: { messageId: `ses-unknown-${tag}`, tags: { relay_message_id: ["x'; DROP TABLE messages; --"] } },
      bounce: { bounceType: 'Permanent', bouncedRecipients: [{ emailAddress: 'nobody@example.test' }], timestamp: new Date().toISOString() },
    };
    const w = await one(owner.pool,
      `INSERT INTO inbound_webhooks (provider, external_id, topic, account, payload) VALUES ('ses',$1,'feedback','ses',$2) RETURNING id`,
      [`test-${tag}-1`, JSON.stringify(payload)]);
    await processSesFeedback(ctx, w!.id);
    const row = await one(owner.pool, `SELECT status, error FROM inbound_webhooks WHERE id = $1`, [w!.id]);
    expect(row!.status).toBe('processed');
    expect(row!.error).toMatch(/matched no message.*malformed/);
  });
});

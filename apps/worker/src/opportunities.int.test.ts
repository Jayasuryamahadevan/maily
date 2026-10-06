/**
 * Revenue-opportunity facts over real rows: every count in a snapshot must match a hand-built
 * fixture exactly, including the people who must NOT count (unsubscribed, suppressed, inside the
 * abandonment grace period, already converted).
 */
import { randomUUID } from 'node:crypto';
import pino from 'pino';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Db, many, one } from '@relay/db';
import { computeOpportunities, enqueueStaleOpportunitySnapshots } from './opportunities.js';
import type { Ctx } from './context.js';

const HOST = process.env.RELAY_TEST_PG ?? '127.0.0.1:5433';
const db = new Db(`postgres://relay_worker:relay_worker@${HOST}/relay`, 4);
const owner = new Db(`postgres://relay_owner:relay_owner@${HOST}/relay`, 2);
const orgId = randomUUID();
const brandId = randomUUID();
const NOW = new Date(Date.now() - 60_000);
const ago = (d: number, h = 0) => new Date(NOW.getTime() - d * 86_400_000 - h * 3_600_000);
const ctx = { db, now: () => NOW, log: pino({ level: 'silent' }) } as unknown as Ctx;
const ids: Record<string, string> = {};

async function profile(key: string, consent: 'subscribed' | 'unsubscribed', consentAt: Date) {
  const r = await one(db.pool,
    `INSERT INTO profiles (brand_id, email, email_consent, consent_at) VALUES ($1,$2,$3,$4) RETURNING id`,
    [brandId, `${key}-${brandId.slice(0, 8)}@example.test`, consent, consentAt]);
  ids[key] = r!.id;
  return r!.id as string;
}
const event = (key: string, metric: string, at: Date, value: number | null = null) =>
  db.query(`INSERT INTO events (brand_id, profile_id, metric, occurred_at, value) VALUES ($1,$2,$3,$4,$5)`, [brandId, ids[key], metric, at, value]);
const order = (key: string, at: Date, total: number) =>
  db.query(`INSERT INTO orders (brand_id, external_id, profile_id, placed_at, currency, total, source_updated_at) VALUES ($1,$2,$3,$4,'USD',$5,$4)`,
    [brandId, randomUUID(), ids[key], at, total]);
async function sent(key: string, at: Date, o: { flowId?: string } = {}) {
  const r = await one(db.pool,
    `INSERT INTO messages (brand_id, profile_id, kind, idempotency_key, status, decision, sent_at, created_at, flow_id)
     VALUES ($1,$2,'marketing',$3,'sent','{}',$4,$4,$5) RETURNING id`, [brandId, ids[key], randomUUID(), at, o.flowId ?? null]);
  return r!.id as string;
}
const range = (prefix: string, from: number, to: number) => Array.from({ length: to - from + 1 }, (_, i) => `${prefix}${from + i}`);

beforeAll(async () => {
  await owner.query(`INSERT INTO organizations (id, name) VALUES ($1, 'opportunities test')`, [orgId]);
  await owner.query(`INSERT INTO brands (id, org_id, name, slug, currency) VALUES ($1,$2,'Opportunities test',$3,'USD')`, [brandId, orgId, `opp-${brandId.slice(0, 8)}`]);
  await db.query(`INSERT INTO integrations (brand_id, provider, external_account, status) VALUES ($1,'shopify',$2,'active')`, [brandId, `opp-${brandId}.myshopify.com`]);

  for (const k of range('s', 1, 25)) await profile(k, 'subscribed', ago(120)); // established subscribers
  for (const k of range('n', 1, 22)) await profile(k, 'subscribed', ago(5)); // new subscribers
  await profile('u1', 'unsubscribed', ago(120));
  await profile('sup1', 'subscribed', ago(120));
  await db.query(`INSERT INTO suppressions (brand_id, email, reason) SELECT brand_id, email, 'manual' FROM profiles WHERE id = $1`, [ids.sup1]);

  // Checkouts: s1–s21 abandoned (100 each); s22 bought within the hour; u1 abandoned but unreachable;
  // sup1 abandoned but suppressed; s23 is still inside the 24 h grace period.
  for (const k of range('s', 1, 21)) await event(k, 'Started Checkout', ago(3), 100);
  await event('s22', 'Started Checkout', ago(3), 80);
  await event('s22', 'Placed Order', ago(3, -1), 80);
  await event('u1', 'Started Checkout', ago(3), 500);
  await event('sup1', 'Started Checkout', ago(3), 700);
  await event('s23', 'Started Checkout', ago(0, 2), 60);

  // Browsing: every new subscriber viewed a product; n3 then added to cart.
  for (const k of range('n', 1, 22)) await event(k, 'Viewed Product', ago(2));
  await event('n3', 'Added to Cart', ago(2, -1));

  // Orders: n1/n2 are first-time buyers; s24 is a repeat customer; s25 newly lapsed; s3 long lapsed.
  await order('n1', ago(4), 50);
  await order('n2', ago(4), 70);
  await order('s24', ago(200), 40);
  await order('s24', ago(10), 90);
  await order('s25', ago(100), 30);
  await order('s3', ago(400), 30);
  await order('u1', ago(100), 30);

  // Mail: s1–s5 were emailed recently; s6–s11 got five emails 100 days ago and only s11 clicked.
  for (const k of range('s', 1, 5)) await sent(k, ago(10));
  for (const k of range('s', 6, 11)) for (let i = 0; i < 5; i++) await sent(k, ago(100 + i));
  const clicked = await sent('s11', ago(99));
  await db.query(`INSERT INTO message_events (brand_id, message_id, type, machine, at) VALUES ($1,$2,'click',false,$3)`, [brandId, clicked, ago(99)]);
});

afterAll(async () => {
  await owner.tx(async (tx) => {
    await tx.query(`SELECT set_config('relay.allow_erasure', 'on', true)`);
    await tx.query(`DELETE FROM events WHERE brand_id = $1`, [brandId]);
    await tx.query(`DELETE FROM jobs WHERE brand_id = $1`, [brandId]);
    await tx.query(`DELETE FROM organizations WHERE id = $1`, [orgId]);
  });
  await Promise.all([db.end(), owner.end()]);
});

describe('revenue opportunity facts', () => {
  it('counts exactly the reachable people each opportunity is about', async () => {
    await computeOpportunities(ctx, brandId);
    const snap = await one(db.pool, `SELECT facts, report FROM opportunity_snapshots WHERE brand_id = $1 ORDER BY computed_at DESC LIMIT 1`, [brandId]);
    const f = snap!.facts;
    expect(f.reachable).toBe(47); // 25 established + 22 new; not u1 (unsubscribed) or sup1 (suppressed)
    expect(f.commerce).toEqual({ connected: true, healthy: false });
    expect(f.checkout).toEqual({ abandoned: 23, abandonedReachable: 21, abandonedValueReachable: 2100 });
    expect(f.tracking).toEqual({ viewedProduct30d: 22, startedCheckout30d: 25 });
    expect(f.browse).toEqual({ shoppersReachable: 21 });
    expect(f.welcome).toEqual({ newSubscribers: 22, newSubscribersWithoutOrder: 20 });
    expect(f.postPurchase).toEqual({ firstTimeBuyersReachable: 2 });
    expect(f.winBack).toEqual({ lapsedReachable: 2, newlyLapsedReachable: 1 });
    expect(f.orders).toEqual({ count30d: 3, count90d: 3, revenue90d: 210 });
    expect(f.dormant).toEqual({ notMailedReachable: 20 });
    expect(f.unengaged).toEqual({ mailedReachable: 11, unengagedReachable: 5 });
    // Snapshots hold aggregates only: no profile ids or addresses.
    const text = JSON.stringify(snap);
    for (const id of Object.values(ids)) expect(text).not.toContain(id);
    expect(text).not.toContain('@example.test');

    const ab = snap!.report.opportunities.find((o: { key: string }) => o.key === 'abandoned_checkout');
    expect(ab).toMatchObject({ state: 'open', valueAtStake: { amount: 2100, currency: 'USD' }, estimate: { amount: 105 } });
  });

  it('marks an opportunity covered by a live flow and reports what that flow earned', async () => {
    const def = { trigger: { type: 'event', metric: 'Started Checkout' }, entry: 'e', reentry: { mode: 'once' },
      nodes: { e: { type: 'send_email', templateId: randomUUID(), subject: 'Back to your cart', next: null } } };
    const flow = await one(db.pool, `INSERT INTO flows (brand_id, name, status, definition, trigger_type, trigger_key) VALUES ($1,'Cart rescue','live',$2,'event','Started Checkout') RETURNING id`,
      [brandId, JSON.stringify(def)]);
    const msg = await sent('s1', ago(2), { flowId: flow!.id });
    await db.query(`INSERT INTO attributions (brand_id, order_external_id, message_id, flow_id, model, amount, currency, reason, order_at)
                    VALUES ($1,$2,$3,$4,'{}',123.45,'USD','click',$5)`, [brandId, randomUUID(), msg, flow!.id, ago(1)]);
    await computeOpportunities({ ...ctx, now: () => new Date(NOW.getTime() + 1_000) }, brandId);
    const snap = await one(db.pool, `SELECT facts, report FROM opportunity_snapshots WHERE brand_id = $1 ORDER BY computed_at DESC LIMIT 1`, [brandId]);
    const ab = snap!.report.opportunities.find((o: { key: string }) => o.key === 'abandoned_checkout');
    expect(ab).toMatchObject({ state: 'covered', estimate: null, coveredBy: [{ id: flow!.id, name: 'Cart rescue' }], realized: { amount: 123.45, orders: 1 } });
    expect(snap!.facts.liveFlows).toEqual([{ id: flow!.id, name: 'Cart rescue', covers: 'abandoned_checkout', firstSendDelayHours: 0 }]);
    expect(JSON.stringify(snap!.facts)).not.toContain('Back to your cart'); // definitions are summarised, not copied
  });

  it('enqueues refreshes only for brands without a fresh snapshot, once per brand', async () => {
    await enqueueStaleOpportunitySnapshots(ctx, 100_000);
    expect(await many(db.pool, `SELECT 1 FROM jobs WHERE brand_id = $1 AND kind = 'opportunities.compute' AND status = 'queued'`, [brandId])).toHaveLength(0);
    await db.query(`UPDATE opportunity_snapshots SET computed_at = computed_at - interval '2 days' WHERE brand_id = $1`, [brandId]);
    await enqueueStaleOpportunitySnapshots(ctx, 100_000);
    await enqueueStaleOpportunitySnapshots(ctx, 100_000);
    expect(await many(db.pool, `SELECT 1 FROM jobs WHERE brand_id = $1 AND kind = 'opportunities.compute' AND status = 'queued'`, [brandId])).toHaveLength(1);
  });
});

/**
 * Adds an idempotent, representative analytics fixture to a dedicated local demo brand.
 *
 * Run after `pnpm db:seed`:
 *   set -a; source .env; set +a
 *   pnpm demo:analytics
 *
 * The ordinary seed stays a clean development workspace. This opt-in fixture creates a separate
 * Northwind Analytics Demo brand and supplies enough
 * decisions, engagement and commerce evidence to make every Reports dashboard section useful in
 * a product demo.
 */
import { Db, many, one, type Queryable } from '../packages/db/src/client.js';
import { gatherOpportunityFacts, insertOpportunitySnapshot } from '../packages/db/src/opportunities.js';
import { assessRevenueOpportunities } from '../packages/core/src/opportunities.js';

if (process.env.NODE_ENV === 'production') {
  console.error('Refusing to add demo analytics to a production database.');
  process.exit(1);
}

const databaseUrl = process.env.DATABASE_URL_OWNER;
if (!databaseUrl) {
  console.error('DATABASE_URL_OWNER is required (source .env first).');
  process.exit(1);
}

const CAMPAIGN_NAME = 'Autumn Collection Launch (sample)';
const FLOW_NAME = 'Welcome Series (sample)';
const BRAND_NAME = 'Northwind Analytics Demo';
const BRAND_SLUG = 'northwind-analytics-demo';
const PREFIX = 'demo-analytics';

type DemoMessage = { id: string; profileId: string; day: number; channel: 'campaign' | 'flow' };
type DemoProfile = { id: string; email: string };
type Daily = {
  sent: number; delivered: number; hardBounces: number; softBounces: number; policyBlocks: number;
  complaints: number; unsubscribes: number; humanOpens: number; machineOpens: number; humanClicks: number; botClicks: number;
};

const emptyDaily = (): Daily => ({
  sent: 0, delivered: 0, hardBounces: 0, softBounces: 0, policyBlocks: 0,
  complaints: 0, unsubscribes: 0, humanOpens: 0, machineOpens: 0, humanClicks: 0, botClicks: 0,
});

async function storeMessage(
  tx: Queryable, args: { brandId: string; profileId: string; email: string; templateId: string; campaignId?: string; flowId?: string; day: number; key: string; subject: string },
): Promise<DemoMessage> {
  const r = await one(tx,
    `INSERT INTO messages
       (brand_id, profile_id, kind, campaign_id, flow_id, flow_node, template_id, template_version,
        idempotency_key, status, decision, to_email, subject, provider, provider_message_id, created_at, sent_at)
     VALUES ($1,$2,'marketing',$3,$4,$5,$6,1,$7,'sent',$8::jsonb,$9,$10,'smtp',$11,
             now() - make_interval(days => $12::int), now() - make_interval(days => $12::int))
     ON CONFLICT (brand_id, idempotency_key) DO UPDATE SET
       profile_id = EXCLUDED.profile_id, campaign_id = EXCLUDED.campaign_id, flow_id = EXCLUDED.flow_id,
       flow_node = EXCLUDED.flow_node, template_id = EXCLUDED.template_id, template_version = EXCLUDED.template_version,
       status = EXCLUDED.status, decision = EXCLUDED.decision, to_email = EXCLUDED.to_email, subject = EXCLUDED.subject,
       provider = EXCLUDED.provider, provider_message_id = EXCLUDED.provider_message_id,
       created_at = EXCLUDED.created_at, sent_at = EXCLUDED.sent_at
     RETURNING id`,
    [args.brandId, args.profileId, args.campaignId ?? null, args.flowId ?? null, args.flowId ? 'welcomeEmail' : null,
      args.templateId, args.key, JSON.stringify({ outcome: 'send', checks: [{ name: 'consent', result: 'pass' }, { name: 'suppression', result: 'pass' }] }),
      args.email, args.subject, `${PREFIX}-${args.key}`, args.day]);
  if (!r) throw new Error(`Could not store demo message ${args.key}`);
  return { id: String(r.id), profileId: args.profileId, day: args.day, channel: args.flowId ? 'flow' : 'campaign' };
}

async function storeEvent(tx: Queryable, m: DemoMessage, type: 'delivered' | 'open' | 'click' | 'unsubscribe', machine: boolean, hours: number) {
  await tx.query(
    `INSERT INTO message_events (brand_id, message_id, type, machine, machine_reasons, detail, external_id, at)
     SELECT brand_id, $1, $2, $3, $4, $5::jsonb, $6,
            now() - make_interval(days => $7::int) + make_interval(hours => $8::int)
     FROM messages WHERE id = $1
     ON CONFLICT (external_id) WHERE external_id IS NOT NULL DO NOTHING`,
    [m.id, type, machine, machine ? ['demo_machine'] : null, JSON.stringify({ source: 'demo_analytics' }),
      `${PREFIX}:event:${m.id}:${type}`, m.day, hours],
  );
}

async function storeNotSentDecisions(tx: Queryable, brandId: string, profileIds: string[], templateId: string, campaignId: string, flowId: string) {
  const rows = [
    { key: 'skipped-smart-sending', profileId: profileIds[6]!, status: 'skipped', reason: 'smart_sending', day: 5, campaignId, flowId: null },
    { key: 'skipped-topic', profileId: profileIds[7]!, status: 'skipped', reason: 'topic_unsubscribed', day: 9, campaignId, flowId: null },
    { key: 'deferred-quiet-hours', profileId: profileIds[8]!, status: 'deferred', reason: 'quiet_hours', day: 3, campaignId: null, flowId },
    { key: 'failed-ambiguous', profileId: profileIds[9]!, status: 'failed', reason: null, day: 11, campaignId: null, flowId },
  ] as const;
  for (const x of rows) {
    await tx.query(
      `INSERT INTO messages (brand_id, profile_id, kind, campaign_id, flow_id, template_id, template_version, idempotency_key,
                             status, decision, skip_reason, error, created_at, deferred_until)
       VALUES ($1,$2,'marketing',$3,$4,$5,1,$6,$7,$8::jsonb,$9,$10,
               now() - make_interval(days => $11::int),
               CASE WHEN $7 = 'deferred' THEN now() - make_interval(days => $11::int) + interval '8 hours' ELSE NULL END)
       ON CONFLICT (brand_id, idempotency_key) DO UPDATE SET
         status = EXCLUDED.status, decision = EXCLUDED.decision, skip_reason = EXCLUDED.skip_reason,
         error = EXCLUDED.error, created_at = EXCLUDED.created_at, deferred_until = EXCLUDED.deferred_until`,
      [brandId, x.profileId, x.campaignId, x.flowId, templateId, `${PREFIX}:${x.key}`, x.status,
        JSON.stringify({ outcome: x.status, reason: x.reason ?? 'ambiguous_after_crash' }), x.reason,
        x.status === 'failed' ? 'ambiguous: demo provider hand-off interruption' : null, x.day],
    );
  }
}

async function storeOrders(tx: Queryable, brandId: string, messages: DemoMessage[], campaignId: string, flowId: string) {
  const campaign = messages.filter((m) => m.channel === 'campaign');
  const flow = messages.filter((m) => m.channel === 'flow');
  const orders = [
    { key: 'order-campaign-1', message: campaign[0]!, amount: 160, attributed: true },
    { key: 'order-campaign-2', message: campaign[2]!, amount: 235, attributed: true },
    { key: 'order-flow-1', message: flow[0]!, amount: 110, attributed: true },
    // This profile's bot click is counted only by the industry-default raw model, visibly
    // demonstrating why Relay's human-click view is deliberately more conservative.
    { key: 'order-machine-click', message: campaign[5]!, amount: 95, attributed: false },
    { key: 'order-organic', message: campaign[8]!, amount: 70, attributed: false },
  ];
  for (const x of orders) {
    const externalId = `${PREFIX}:${x.key}`;
    await tx.query(
      `INSERT INTO orders (brand_id, external_id, profile_id, placed_at, currency, total, refunded, status, source_updated_at, raw_hash, shop)
       VALUES ($1,$2,$3, now() - make_interval(days => $4::int) + interval '8 hours', 'USD', $5, 0, 'placed',
               now() - make_interval(days => $4::int) + interval '8 hours', $6, 'northwind-demo.myshopify.com')
       ON CONFLICT (brand_id, external_id) DO UPDATE SET profile_id = EXCLUDED.profile_id, placed_at = EXCLUDED.placed_at,
         total = EXCLUDED.total, refunded = 0, status = 'placed', source_updated_at = EXCLUDED.source_updated_at, raw_hash = EXCLUDED.raw_hash, shop = EXCLUDED.shop`,
      [brandId, externalId, x.message.profileId, x.message.day, x.amount, `${PREFIX}:${x.key}`],
    );
    if (!x.attributed) continue;
    await tx.query(
      `INSERT INTO attributions (brand_id, order_external_id, message_id, campaign_id, flow_id, model, amount, currency, reason, touch_at, order_at)
       VALUES ($1,$2,$3,$4,$5,'{"touch":"click","windowHours":72}'::jsonb,$6,'USD','demo_human_click',
               now() - make_interval(days => $7::int) + interval '5 hours', now() - make_interval(days => $7::int) + interval '8 hours')
       ON CONFLICT (brand_id, order_external_id) DO UPDATE SET message_id = EXCLUDED.message_id, campaign_id = EXCLUDED.campaign_id,
         flow_id = EXCLUDED.flow_id, model = EXCLUDED.model, amount = EXCLUDED.amount, reason = EXCLUDED.reason,
         touch_at = EXCLUDED.touch_at, order_at = EXCLUDED.order_at`,
      [brandId, externalId, x.message.id, x.message.channel === 'campaign' ? campaignId : null,
        x.message.channel === 'flow' ? flowId : null, x.amount, x.message.day],
    );
  }
}

/**
 * Store behaviour for the Revenue opportunities page: 80 demo shoppers whose checkouts, product views,
 * orders and subscription dates produce every opportunity kind with realistic (made-up) values.
 * Idempotent: the shoppers are upserted and their demo events and orders are replaced on every run.
 */
async function storeOpportunityFixture(tx: Queryable, brandId: string) {
  const day = (d: number, h = 0) => `now() - make_interval(days => ${d}, hours => ${h})`;
  const ids: string[] = [];
  for (let i = 0; i < 80; i++) {
    const consentDays = i < 40 ? 120 : i < 60 ? 6 : 200;
    const r = await one(tx,
      `INSERT INTO profiles (brand_id, email, first_name, email_consent, consent_source, consent_at, properties)
       VALUES ($1,$2,$3,'subscribed','demo_analytics', ${day(consentDays)}, '{"demo":"opportunities"}'::jsonb)
       ON CONFLICT (brand_id, email) WHERE email IS NOT NULL AND merged_into IS NULL DO UPDATE SET email_consent = 'subscribed', consent_at = EXCLUDED.consent_at
       RETURNING id`, [brandId, `shopper-${String(i).padStart(2, '0')}@northwind-demo.test`, `Shopper ${i}`]);
    ids.push(String(r!.id));
  }
  await tx.query(`DELETE FROM events WHERE brand_id = $1 AND source = 'demo_opportunities'`, [brandId]);
  await tx.query(`DELETE FROM orders WHERE brand_id = $1 AND external_id LIKE 'demo-opp-%'`, [brandId]);
  const event = (i: number, metric: string, d: number, h: number, value: number | null = null) => tx.query(
    `INSERT INTO events (brand_id, profile_id, metric, occurred_at, value, source) VALUES ($1,$2,$3, ${day(d, h)}, $4, 'demo_opportunities')`,
    [brandId, ids[i], metric, value]);
  const order = (i: number, d: number, total: number) => tx.query(
    `INSERT INTO orders (brand_id, external_id, profile_id, placed_at, currency, total, status, source_updated_at, shop)
     VALUES ($1,$2,$3, ${day(d)}, 'USD', $4, 'placed', ${day(d)}, 'northwind-demo.myshopify.com')`,
    [brandId, `demo-opp-${i}-${d}`, ids[i], total]);
  // Checkouts: shoppers 0–29 started one; 0–4 finished within the hour, the rest abandoned it.
  for (let i = 0; i < 30; i++) {
    await event(i, 'Started Checkout', 2 + (i % 18), 3, 60 + (i * 7) % 130);
    if (i < 5) await event(i, 'Placed Order', 2 + (i % 18), 2, 60 + (i * 7) % 130);
  }
  // Product views without a cart or checkout: shoppers 30–59.
  for (let i = 30; i < 60; i++) await event(i, 'Viewed Product', 2 + (i % 9), 1);
  // New subscribers 40–47 made a first order; 60–71 lapsed this month; 72–79 lapsed long ago.
  for (let i = 40; i < 48; i++) await order(i, 3 + (i % 5), 70 + i);
  for (let i = 60; i < 72; i++) await order(i, 92 + (i % 25), 95);
  for (let i = 72; i < 80; i++) await order(i, 220 + i, 110);
  // A steady trickle of recent repeat orders sets the average order value.
  for (let i = 0; i < 5; i++) { await order(i, 20 + i, 85); await order(i, 40 + i, 75); }
}

async function seed() {
  const db = new Db(databaseUrl!, 2);
  try {
    await db.tx(async (tx) => {
      const source = await one(tx,
        `SELECT b.org_id, b.timezone, b.currency, b.postal_address, b.default_from_name, b.default_from_email, b.reply_to, b.settings,
                t.format, t.source, t.text_source
         FROM brands b JOIN templates t ON t.brand_id = b.id AND t.name = 'Autumn launch'
         WHERE b.slug = 'northwind' ORDER BY b.created_at LIMIT 1`);
      if (!source) throw new Error('Northwind base seed not found. Run pnpm db:seed first.');
      let brand = await one(tx, `SELECT id FROM brands WHERE org_id = $1 AND slug = $2`, [source.org_id, BRAND_SLUG]);
      if (!brand) {
        brand = await one(tx,
          `INSERT INTO brands (org_id, name, slug, timezone, currency, postal_address, default_from_name, default_from_email, reply_to, review_status, send_status, settings)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,'approved','warming',$10::jsonb) RETURNING id`,
          [source.org_id, BRAND_NAME, BRAND_SLUG, source.timezone, source.currency, source.postal_address,
            source.default_from_name, source.default_from_email, source.reply_to, JSON.stringify(source.settings)]);
      }
      if (!brand) throw new Error('Could not create the analytics demo brand.');
      const brandId = String(brand.id);
      let template = await one(tx, `SELECT id FROM templates WHERE brand_id = $1 AND name = 'Autumn launch'`, [brandId]);
      if (!template) {
        template = await one(tx, `INSERT INTO templates (brand_id, name, format, source, text_source) VALUES ($1,'Autumn launch',$2,$3,$4) RETURNING id`,
          [brandId, source.format, source.source, source.text_source]);
        if (template) {
          await tx.query(`INSERT INTO template_versions (template_id, brand_id, version, format, source, text_source, created_by) VALUES ($1,$2,1,$3,$4,$5,'system:demo') ON CONFLICT DO NOTHING`,
            [template.id, brandId, source.format, source.source, source.text_source]);
        }
      }
      if (!template) throw new Error('Could not create the analytics demo template.');
      const templateId = String(template.id);
      await tx.query(
        `INSERT INTO profiles (brand_id, email, first_name, last_name, timezone, country, properties, email_consent, consent_source, consent_at, consent_confirmed_at)
         SELECT $1, email, first_name, last_name, timezone, country, properties, 'subscribed', 'demo_analytics', now(), now()
         FROM profiles WHERE brand_id = (SELECT id FROM brands WHERE slug = 'northwind' ORDER BY created_at LIMIT 1)
           AND email IS NOT NULL AND merged_into IS NULL AND properties @> '{"seed":true}'::jsonb
         ON CONFLICT (brand_id, email) WHERE email IS NOT NULL AND merged_into IS NULL DO UPDATE SET
           first_name = EXCLUDED.first_name, last_name = EXCLUDED.last_name, timezone = EXCLUDED.timezone, country = EXCLUDED.country`,
        [brandId],
      );
      const profiles = await many<DemoProfile>(tx, `SELECT id, email FROM profiles WHERE brand_id = $1 AND email IS NOT NULL AND merged_into IS NULL ORDER BY email LIMIT 10`, [brandId]);
      if (profiles.length < 10) throw new Error('Northwind base seed needs ten profiles. Run pnpm db:seed first.');

      let campaign = await one(tx, `SELECT id FROM campaigns WHERE brand_id = $1 AND name = $2`, [brandId, CAMPAIGN_NAME]);
      if (!campaign) {
        campaign = await one(tx,
          `INSERT INTO campaigns (brand_id, name, status, template_id, template_version, subject, audience, smart_sending_hours,
                                  recipient_count, send_started_at, send_finished_at, created_by)
           VALUES ($1,$2,'sent',$3,1,'First look: the autumn collection', '{"include":[],"exclude":[]}'::jsonb,0,10,
                   now() - interval '21 days', now() - interval '2 days', 'system:demo') RETURNING id`, [brandId, CAMPAIGN_NAME, templateId]);
      }
      if (!campaign) throw new Error('Could not create demo campaign');
      const campaignId = String(campaign.id);

      const definition = {
        trigger: { type: 'event', metric: 'Subscribed to Newsletter' }, entry: 'welcomeEmail',
        nodes: { welcomeEmail: { type: 'send_email', templateId, subject: 'Welcome to Northwind', smartSendingHours: 0, next: null } },
        reentry: { mode: 'once' }, holdoutPercent: 10,
      };
      let flow = await one(tx, `SELECT id FROM flows WHERE brand_id = $1 AND name = $2`, [brandId, FLOW_NAME]);
      if (!flow) {
        flow = await one(tx, `INSERT INTO flows (brand_id, name, status, definition, trigger_type, trigger_key, created_by)
          VALUES ($1,$2,'live',$3::jsonb,'event','Subscribed to Newsletter','system:demo') RETURNING id`, [brandId, FLOW_NAME, JSON.stringify(definition)]);
      }
      if (!flow) throw new Error('Could not create demo flow');
      const flowId = String(flow.id);
      await tx.query(
        `INSERT INTO flow_versions (flow_id, brand_id, version, definition, template_versions, created_by)
         VALUES ($1,$2,1,$3::jsonb,$4::jsonb,'system:demo')
         ON CONFLICT (flow_id, version) DO UPDATE SET definition = EXCLUDED.definition, template_versions = EXCLUDED.template_versions`,
        [flowId, brandId, JSON.stringify(definition), JSON.stringify({ welcomeEmail: 1 })],
      );

      const rollups = new Map<number, Daily>();
      const daily = (day: number) => {
        const current = rollups.get(day) ?? emptyDaily();
        rollups.set(day, current);
        return current;
      };
      const sent: DemoMessage[] = [];
      const campaignDays = [2, 4, 6, 8, 10, 12, 14, 16, 18, 20];
      for (const [i, p] of profiles.entries()) {
        const m = await storeMessage(tx, { brandId, profileId: String(p.id), email: String(p.email), templateId, campaignId, day: campaignDays[i]!,
          key: `${PREFIX}:campaign:${String(p.id)}`, subject: 'First look: the autumn collection' });
        sent.push(m);
        await tx.query(`INSERT INTO campaign_recipients (campaign_id, brand_id, profile_id, batch, holdout, status) VALUES ($1,$2,$3,0,false,'done') ON CONFLICT (campaign_id, profile_id) DO UPDATE SET status = 'done'`, [campaignId, brandId, p.id]);
      }
      for (const [i, p] of profiles.slice(0, 4).entries()) {
        sent.push(await storeMessage(tx, { brandId, profileId: String(p.id), email: String(p.email), templateId, flowId, day: [1, 3, 5, 7][i]!,
          key: `${PREFIX}:flow:${String(p.id)}`, subject: 'Welcome to Northwind' }));
      }

      for (const [i, m] of sent.entries()) {
        const r = daily(m.day);
        r.sent += 1; r.delivered += 1;
        await storeEvent(tx, m, 'delivered', false, 1);
        const humanOpen = m.channel === 'campaign' ? [0, 1, 2, 3, 4, 5].includes(i) : i < 13;
        const humanClick = m.channel === 'campaign' ? [0, 2, 4].includes(i) : i === 10;
        const machineOpen = m.channel === 'campaign' ? [6, 7].includes(i) : i === 13;
        const botClick = m.channel === 'campaign' && i === 5;
        if (humanOpen) { r.humanOpens += 1; await storeEvent(tx, m, 'open', false, 4); }
        if (machineOpen) { r.machineOpens += 1; await storeEvent(tx, m, 'open', true, 3); }
        if (humanClick) { r.humanClicks += 1; await storeEvent(tx, m, 'click', false, 5); }
        if (botClick) { r.botClicks += 1; await storeEvent(tx, m, 'click', true, 5); }
      }
      const unsubscribe = sent.find((m) => m.channel === 'campaign' && m.day === 20)!;
      daily(unsubscribe.day).unsubscribes += 1;
      await storeEvent(tx, unsubscribe, 'unsubscribe', false, 6);

      for (const [day, r] of rollups) {
        await tx.query(
          `INSERT INTO deliverability_daily (brand_id, day, provider, sent, delivered, hard_bounces, soft_bounces, policy_blocks,
                                             complaints, unsubscribes, human_opens, machine_opens, human_clicks, bot_clicks)
           VALUES ($1, current_date - $2::int, 'all', $3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13)
           ON CONFLICT (brand_id, day, provider) DO UPDATE SET sent = EXCLUDED.sent, delivered = EXCLUDED.delivered,
             hard_bounces = EXCLUDED.hard_bounces, soft_bounces = EXCLUDED.soft_bounces, policy_blocks = EXCLUDED.policy_blocks,
             complaints = EXCLUDED.complaints, unsubscribes = EXCLUDED.unsubscribes, human_opens = EXCLUDED.human_opens,
             machine_opens = EXCLUDED.machine_opens, human_clicks = EXCLUDED.human_clicks, bot_clicks = EXCLUDED.bot_clicks`,
          [brandId, day, r.sent, r.delivered, r.hardBounces, r.softBounces, r.policyBlocks, r.complaints,
            r.unsubscribes, r.humanOpens, r.machineOpens, r.humanClicks, r.botClicks],
        );
      }
      await storeOpportunityFixture(tx, brandId);
      await storeNotSentDecisions(tx, brandId, profiles.map((p) => String(p.id)), templateId, campaignId, flowId);
      await storeOrders(tx, brandId, sent, campaignId, flowId);
      for (const profileId of new Set(sent.map((m) => m.profileId))) {
        await tx.query(`INSERT INTO billing_usage (brand_id, period, profile_id, first_sent_at) VALUES ($1,to_char(current_date,'YYYY-MM'),$2,now()) ON CONFLICT DO NOTHING`, [brandId, profileId]);
      }
      console.log(`Seeded analytics demo for ${BRAND_NAME} (${brandId}): ${sent.length} sent messages, 5 store orders, and 3 human-click attributions.`);
      return brandId;
    }).then(async (brandId) => {
      // Compute the Revenue opportunities snapshot now so the page is populated without a worker.
      const now = new Date();
      const facts = await db.tx((tx) => gatherOpportunityFacts(tx, brandId, now, { connected: false, healthy: false }));
      const report = assessRevenueOpportunities(facts);
      await insertOpportunitySnapshot(db.pool, brandId, now, facts, report);
      console.log(`Revenue opportunities: ${report.totals.open} open (planning total ${report.currency} ${report.totals.openEstimate.toLocaleString('en-US')}/month).`);
    });
  } finally {
    await db.end();
  }
}

seed().catch((err) => {
  console.error(err instanceof Error ? err.message : err);
  process.exit(1);
});

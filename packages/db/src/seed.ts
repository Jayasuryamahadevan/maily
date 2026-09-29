/**
 * Local development seed: one agency, one approved brand, an owner, a subscribed audience, a
 * compliant template, a segment and a sending domain. Safe to re-run (everything is keyed by slug
 * or email). Refuses to run with NODE_ENV=production — seed data must never reach real tenants.
 *
 *   pnpm db:seed                       # uses DATABASE_URL_OWNER and RELAY_MASTER_KEY
 *   RELAY_SEED_EMAIL=you@example.com pnpm db:seed
 */
import { generateKeyPairSync } from 'node:crypto';
import { LocalKeyProvider, seal } from '@relay/core';
import { Db, one } from './client.js';

if (process.env.NODE_ENV === 'production') {
  console.error('Refusing to seed a production database.');
  process.exit(1);
}
const url = process.env.DATABASE_URL_OWNER;
const masterKey = process.env.RELAY_MASTER_KEY;
if (!url || !masterKey) {
  console.error('DATABASE_URL_OWNER and RELAY_MASTER_KEY are required (source .env first).');
  process.exit(1);
}

const OWNER_EMAIL = (process.env.RELAY_SEED_EMAIL ?? 'demo@relay.test').toLowerCase();
const DOMAIN = 'mail.relay.test';

const TEMPLATE = `<mjml>
  <mj-body background-color="#f4f4f5">
    <mj-section background-color="#ffffff" padding="32px">
      <mj-column>
        <mj-text font-size="22px" font-weight="700">Hi {{ profile.first_name | default: "there" }},</mj-text>
        <mj-text font-size="15px" line-height="1.6">Our autumn collection just landed. As a subscriber you get first pick.</mj-text>
        <mj-button background-color="#111827" href="https://example.com/collections/autumn">Shop the collection</mj-button>
      </mj-column>
    </mj-section>
    <mj-section padding="16px">
      <mj-column>
        <mj-text font-size="12px" color="#6b7280" align="center">
          {{ brand.name }} · {{ brand.postal_address }}<br/>
          <a href="{{ unsubscribe_url }}" style="color:#6b7280">Unsubscribe</a>
        </mj-text>
      </mj-column>
    </mj-section>
  </mj-body>
</mjml>`;

const PEOPLE = [
  ['ada@example.com', 'Ada', 'Lovelace', 'GB'], ['grace@example.com', 'Grace', 'Hopper', 'US'],
  ['alan@example.com', 'Alan', 'Turing', 'GB'], ['katherine@example.com', 'Katherine', 'Johnson', 'US'],
  ['edsger@example.com', 'Edsger', 'Dijkstra', 'NL'], ['barbara@example.com', 'Barbara', 'Liskov', 'US'],
  ['donald@example.com', 'Donald', 'Knuth', 'US'], ['margaret@example.com', 'Margaret', 'Hamilton', 'US'],
  ['linus@example.com', 'Linus', 'Torvalds', 'FI'], ['radia@example.com', 'Radia', 'Perlman', 'US'],
] as const;

async function main() {
  const db = new Db(url!, 2);
  const keys = new LocalKeyProvider(masterKey!);
  try {
    await db.tx(async (tx) => {
      const user = await one(tx, `INSERT INTO users (email, name) VALUES ($1, 'Demo Owner')
        ON CONFLICT (email) DO UPDATE SET email = EXCLUDED.email RETURNING id`, [OWNER_EMAIL]);
      let org = await one(tx, `SELECT o.id FROM organizations o JOIN memberships m ON m.org_id = o.id
        WHERE m.user_id = $1 AND o.name = 'Demo Agency'`, [user!.id]);
      if (!org) {
        org = await one(tx, `INSERT INTO organizations (name, kind) VALUES ('Demo Agency', 'agency') RETURNING id`);
        await tx.query(`INSERT INTO memberships (org_id, user_id, role) VALUES ($1,$2,'owner')`, [org!.id, user!.id]);
      }
      // Approved + warming: the demo brand can send to Mailpit immediately, under the warm-up cap.
      const brand = await one(tx,
        `INSERT INTO brands (org_id, name, slug, timezone, currency, postal_address, default_from_name, default_from_email, reply_to, review_status, send_status, settings)
         VALUES ($1, 'Northwind Outfitters', 'northwind', 'America/New_York', 'USD', '123 Market Street, San Francisco, CA 94105, USA',
                 'Northwind', $2, $2, 'approved', 'warming',
                 '{"quietHours":null,"smartSendingHours":16,"attribution":{"touch":"click","windowHours":72},"doubleOptInDefault":true}')
         ON CONFLICT (org_id, slug) DO UPDATE SET review_status = 'approved' RETURNING id`, [org!.id, `hello@${DOMAIN}`]);
      const brandId = brand!.id as string;

      const existingDomain = await one(tx, `SELECT id FROM sending_domains WHERE domain = $1`, [DOMAIN]);
      if (!existingDomain) {
        const { privateKey, publicKey } = generateKeyPairSync('rsa', {
          modulusLength: 2048, publicKeyEncoding: { type: 'spki', format: 'der' }, privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
        });
        // Stays 'pending': .test domains have no DNS. Local sends pass with RELAY_DEV_SKIP_DNS=true (never honoured with SES).
        await tx.query(
          `INSERT INTO sending_domains (brand_id, domain, return_path_domain, dkim_selector, dkim_private_key_sealed, dkim_public_key, warmup_started_at)
           VALUES ($1,$2,$3,'relaydev',$4,$5, now())`,
          [brandId, DOMAIN, `bounce.${DOMAIN}`, await seal(keys, privateKey), `v=DKIM1; k=rsa; p=${publicKey.toString('base64')}`]);
      }

      let list = await one(tx, `SELECT id FROM lists WHERE brand_id = $1 AND name = 'Newsletter'`, [brandId]);
      list ??= await one(tx, `INSERT INTO lists (brand_id, name, double_opt_in) VALUES ($1, 'Newsletter', true) RETURNING id`, [brandId]);
      for (const [email, first, last, country] of PEOPLE) {
        const p = await one(tx,
          `INSERT INTO profiles (brand_id, email, first_name, last_name, country, email_consent, consent_source, consent_at, consent_confirmed_at, properties)
           VALUES ($1,$2,$3,$4,$5,'subscribed','seed', now(), now(), '{"seed":true}')
           ON CONFLICT (brand_id, email) WHERE email IS NOT NULL AND merged_into IS NULL DO UPDATE SET first_name = EXCLUDED.first_name
           RETURNING id`, [brandId, email, first, last, country]);
        await tx.query(`INSERT INTO list_members (brand_id, list_id, profile_id, source) VALUES ($1,$2,$3,'seed') ON CONFLICT DO NOTHING`,
          [brandId, list!.id, p!.id]);
        await tx.query(`INSERT INTO dirty_profiles (brand_id, profile_id) VALUES ($1,$2) ON CONFLICT DO NOTHING`, [brandId, p!.id]);
      }

      const tpl = await one(tx, `SELECT id FROM templates WHERE brand_id = $1 AND name = 'Autumn launch'`, [brandId]);
      if (!tpl) {
        const t = await one(tx, `INSERT INTO templates (brand_id, name, format, source) VALUES ($1, 'Autumn launch', 'mjml', $2) RETURNING id`, [brandId, TEMPLATE]);
        await tx.query(`INSERT INTO template_versions (template_id, brand_id, version, format, source, created_by) VALUES ($1,$2,1,'mjml',$3,'system:seed')`,
          [t!.id, brandId, TEMPLATE]);
      }

      const seg = await one(tx, `SELECT id FROM segments WHERE brand_id = $1 AND name = 'US subscribers'`, [brandId]);
      if (!seg) {
        const s = await one(tx, `INSERT INTO segments (brand_id, name, definition) VALUES ($1, 'US subscribers', $2) RETURNING id`, [brandId,
          JSON.stringify({ all: [{ type: 'profile', field: 'country', op: 'eq', value: 'US' }, { type: 'profile', field: 'email_consent', op: 'eq', value: 'subscribed' }] })]);
        await tx.query(`INSERT INTO jobs (lane, kind, brand_id, payload, dedupe_key) VALUES ('bulk', 'segment.evaluate', $1, $2, $3)
          ON CONFLICT DO NOTHING`, [brandId, JSON.stringify({ segmentId: s!.id }), s!.id]);
      }
      console.log(`Seeded brand "Northwind Outfitters" (${brandId}) for owner ${OWNER_EMAIL}.`);
      console.log(`Sign in at ${process.env.WEB_PUBLIC_URL ?? 'http://localhost:3000'}/login with ${OWNER_EMAIL}; the link arrives in Mailpit.`);
    });
  } finally {
    await db.end();
  }
}

main().catch((e) => { console.error(e); process.exit(1); });

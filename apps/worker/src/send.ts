/**
 * The send pipeline. Every outbound email goes through `sendMessage()`:
 *
 *   claim (idempotency key) → gather facts → preflight decide() → record decision
 *     → render → instrument links → compose + DKIM → provider → record result
 *
 * Delivery guarantee: AT MOST ONCE per idempotency key. If a worker dies after handing the
 * message to the provider but before recording it, the retry finds status 'sending' and marks it
 * failed-ambiguous instead of resending. For marketing mail, a rare miss is far better than a
 * duplicate (the "25 abandoned-cart emails" failure).
 */
import {
  decide, signToken, unseal, warmupDailyCap, monthKey, METRICS,
  type Decision, type MessageKind, type PreflightInput,
} from '@relay/core';
import { one, suppressionFor, ingestEvent, bumpDaily, reserveDailyCapacity, releaseDailyCapacity, capacityRemaining as reservedCapacityRemaining,
  type DailyCapacityLimits, type Queryable } from '@relay/db';
import { renderTemplate, renderSubject, instrumentHtml, composeMessage, ProviderError } from '@relay/mail';
import type { Ctx } from './context.js';

export interface SendSpec {
  brandId: string;
  profileId: string;
  kind: MessageKind;
  templateId: string;
  subject: string;
  preheader?: string | null;
  fromName?: string | null;
  fromEmail?: string | null;
  smartSendingHours: number;
  holdout: boolean;
  idempotencyKey: string;
  source: { campaignId?: string | null; flowId?: string | null; flowRunId?: string | null; flowNode?: string | null };
  /** Flow trigger event properties exposed to templates as `event.*`. */
  eventContext?: Record<string, unknown>;
  /** Test sends bypass consent/audience checks but never auth or suppression. */
  test?: boolean;
}

export interface SendOutcome { messageId: string; outcome: 'sent' | 'skipped' | 'deferred' | 'failed' | 'duplicate'; reason?: string; until?: Date }

export async function sendMessage(ctx: Ctx, s: SendSpec): Promise<SendOutcome> {
  const { db } = ctx;
  const now = ctx.now();

  // 1. Claim the idempotency key.
  const claimed = await one(db.pool,
    `INSERT INTO messages (brand_id, profile_id, kind, campaign_id, flow_id, flow_run_id, flow_node, template_id, idempotency_key, status, decision, subject)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,'queued','{}',$10)
     ON CONFLICT (brand_id, idempotency_key) DO NOTHING RETURNING id, status`,
    [s.brandId, s.profileId, s.kind, s.source.campaignId ?? null, s.source.flowId ?? null, s.source.flowRunId ?? null,
     s.source.flowNode ?? null, s.templateId, s.idempotencyKey, s.subject]);
  let messageId: string;
  if (claimed) {
    messageId = claimed.id;
  } else {
    const ex = await one(db.pool, `SELECT id, status FROM messages WHERE brand_id = $1 AND idempotency_key = $2`, [s.brandId, s.idempotencyKey]);
    if (!ex) throw new Error('idempotency claim vanished');
    messageId = ex.id;
    if (ex.status === 'sending') {
      await db.query(`UPDATE messages SET status = 'failed', error = 'ambiguous: worker stopped mid-send; not retried to avoid duplicates' WHERE id = $1`, [messageId]);
      return { messageId, outcome: 'failed', reason: 'ambiguous_after_crash' };
    }
    if (ex.status !== 'queued' && ex.status !== 'deferred') return { messageId, outcome: 'duplicate' };
  }

  // 2. Gather facts for the decision.
  const facts = await gatherFacts(ctx, db.pool, s, now);
  if ('missing' in facts) {
    await recordDecision(db.pool, messageId, { outcome: 'skip', reason: 'no_email', checks: [{ name: `missing_${facts.missing}`, pass: false }] }, null);
    return { messageId, outcome: 'skipped', reason: `missing_${facts.missing}` };
  }
  const decision = decide(facts.input);
  await recordDecision(db.pool, messageId, decision, facts.profile.email);
  if (decision.outcome === 'skip') return { messageId, outcome: 'skipped', reason: decision.reason };
  if (decision.outcome === 'defer') return { messageId, outcome: 'deferred', reason: decision.reason, until: decision.until };

  // 3. Render and compose.
  const { brand, profile, domain, template } = facts;
  const token = (purpose: string, extra: Record<string, unknown> = {}) =>
    signToken({ b: s.brandId, m: messageId, p: s.profileId, ...extra }, ctx.cfg.signingKey, purpose);
  const unsubscribeUrl = `${ctx.cfg.trackingUrl}/u/${token('unsub')}`;
  const renderCtx = {
    profile: { ...profile.properties, email: profile.email, first_name: profile.first_name, last_name: profile.last_name,
               phone: profile.phone, country: profile.country, external_id: profile.external_id },
    brand: { name: brand.name, postal_address: brand.postal_address ?? '' },
    event: s.eventContext ?? {},
    unsubscribe_url: unsubscribeUrl,
    preferences_url: unsubscribeUrl,
    view_in_browser_url: '#',
  };
  const rendered = await renderTemplate({ format: template.format, source: template.source, textSource: template.text_source }, renderCtx);
  const subject = await renderSubject(s.subject, renderCtx);
  const preheader = s.preheader ? await renderSubject(s.preheader, renderCtx) : null;
  const instrumented = instrumentHtml(withPreheader(rendered.html, preheader), {
    clickUrl: (i, url) => `${ctx.cfg.trackingUrl}/t/c/${token('click', { u: url, i })}`,
    openPixelUrl: `${ctx.cfg.trackingUrl}/t/o/${token('open')}.gif`,
    honeypotUrl: `${ctx.cfg.trackingUrl}/t/c/${token('click', { u: `${ctx.cfg.webUrl}/`, i: -1, h: 1 })}`,
    skip: (url) => url.startsWith(`${ctx.cfg.trackingUrl}/u/`),
  });

  const fromEmail = s.fromEmail ?? brand.default_from_email;
  const fromDomain = fromEmail.split('@')[1]!;
  const returnPath = domain.return_path_domain ? `bounce+${messageId}@${domain.return_path_domain}` : undefined;
  const privateKey = await unseal(ctx.keys, domain.dkim_private_key_sealed);
  const composed = await composeMessage({
    from: { name: s.fromName ?? brand.default_from_name ?? brand.name, email: fromEmail },
    to: profile.email!,
    replyTo: brand.reply_to ?? undefined,
    subject,
    html: instrumented.html,
    text: rendered.text,
    messageId: `<${messageId}@${fromDomain}>`,
    relayMessageId: messageId,
    returnPath,
    listUnsubscribe: s.kind === 'marketing' ? { url: unsubscribeUrl } : undefined,
    feedbackId: `${s.source.campaignId ?? s.source.flowId ?? 'test'}:${s.brandId}:${s.kind}:${ctx.cfg.feedbackIdSender}`,
    dkim: { domainName: domain.domain, keySelector: domain.dkim_selector, privateKey },
  });

  // 4. Reserve hard capacity immediately before hand-off. This is deliberately later than
  // rendering, so a broken template never burns a quota slot, but before the provider call so
  // concurrent worker replicas cannot exceed the daily brand/platform ceiling.
  let reservation: DailyCapacityLimits | null = null;
  if (!s.test) {
    reservation = await dailyLimits(ctx, db.pool, brand, domain, now);
    const reserved = await reserveDailyCapacity(db, reservation);
    if (!reserved.ok) {
      const until = nextCapacityWindow(now);
      const deferred: Decision = {
        outcome: 'defer', reason: 'daily_capacity', until,
        checks: [...decision.checks, { name: 'daily_capacity_reservation', pass: false, detail: `${reserved.exhausted} daily limit reached` }],
      };
      await recordDecision(db.pool, messageId, deferred, profile.email);
      return { messageId, outcome: 'deferred', reason: 'daily_capacity', until };
    }
  }

  // 5. Hand off to the provider under the 'sending' guard.
  await db.query(`UPDATE messages SET status = 'sending', to_email = $2, subject = $3 WHERE id = $1`, [messageId, profile.email, subject]);
  let providerMessageId: string;
  try {
    const r = await ctx.mail.send({
      raw: composed.raw, from: fromEmail, to: profile.email!, returnPath, relayMessageId: messageId, brandId: s.brandId,
      tags: { brand_id: s.brandId, relay_message_id: messageId, kind: s.kind },
    });
    providerMessageId = r.providerMessageId;
  } catch (e) {
    if (e instanceof ProviderError && e.retryable) {
      // Provider definitely did not accept it: safe to retry.
      await db.query(`UPDATE messages SET status = 'queued', error = $2 WHERE id = $1`, [messageId, e.message]);
      if (reservation) await releaseDailyCapacity(db, reservation);
      throw e;
    }
    await db.query(`UPDATE messages SET status = 'failed', error = $2 WHERE id = $1`, [messageId, (e as Error).message.slice(0, 1000)]);
    if (reservation) await releaseDailyCapacity(db, reservation);
    return { messageId, outcome: 'failed', reason: (e as Error).message };
  }

  // 6. Record the result (billing meter, rollups, timeline) atomically.
  await db.tx(async (tx) => {
    await tx.query(`UPDATE messages SET status = 'sent', provider = $2, provider_message_id = $3, sent_at = now(), template_version = $4 WHERE id = $1`,
      [messageId, ctx.mail.name, providerMessageId, template.version]);
    if (!s.test && s.kind === 'marketing') {
      await tx.query(`INSERT INTO billing_usage (brand_id, period, profile_id) VALUES ($1,$2,$3) ON CONFLICT DO NOTHING`,
        [s.brandId, monthKey(now), s.profileId]);
    }
    await bumpDaily(tx, s.brandId, profile.email, 'sent', now);
    await ingestEvent(tx, s.brandId, {
      profile: { id: s.profileId }, metric: METRICS.receivedEmail, source: 'relay', messageId, process: false,
      properties: { message_id: messageId, subject, campaign_id: s.source.campaignId ?? null, flow_id: s.source.flowId ?? null },
    });
  });
  return { messageId, outcome: 'sent' };
}

async function recordDecision(q: Queryable, messageId: string, d: Decision, email: string | null) {
  const status = d.outcome === 'send' ? 'queued' : d.outcome === 'skip' ? 'skipped' : 'deferred';
  await q.query(
    `UPDATE messages SET decision = $2, status = $3, skip_reason = $4, deferred_until = $5, to_email = COALESCE($6, to_email) WHERE id = $1`,
    [messageId, JSON.stringify(d), status, d.outcome === 'skip' ? d.reason : d.outcome === 'defer' ? d.reason : null,
     d.outcome === 'defer' ? d.until : null, email]);
}

async function gatherFacts(ctx: Ctx, q: Queryable, s: SendSpec, now: Date) {
  const brand = await one(q, `SELECT * FROM brands WHERE id = $1`, [s.brandId]);
  const profile = await one(q, `SELECT * FROM profiles WHERE brand_id = $1 AND id = $2`, [s.brandId, s.profileId]);
  const template = await one(q, `SELECT * FROM templates WHERE brand_id = $1 AND id = $2`, [s.brandId, s.templateId]);
  if (!brand) return { missing: 'brand' } as const;
  if (!profile) return { missing: 'profile' } as const;
  if (!template) return { missing: 'template' } as const;

  const fromEmail: string | null = s.fromEmail ?? brand.default_from_email;
  const fromDomain = fromEmail?.split('@')[1]?.toLowerCase() ?? '';
  // The From domain must equal, or be a subdomain of, a verified sending domain (DMARC alignment).
  const domain = await one(q,
    `SELECT * FROM sending_domains WHERE brand_id = $1 AND ($2 = domain::text OR $2 LIKE '%.' || domain::text)
     ORDER BY (status = 'verified') DESC, length(domain::text) DESC LIMIT 1`, [s.brandId, fromDomain]);
  const devSkipDns = process.env.RELAY_DEV_SKIP_DNS === 'true' && ctx.cfg.mail.MAIL_PROVIDER !== 'ses';
  const domainFacts = domain
    ? { verified: devSkipDns || domain.status === 'verified', dmarcPresent: devSkipDns || !!domain.last_check?.dmarcPresent }
    : null;

  const suppression = await suppressionFor(q, s.brandId, profile.email);
  const last = await one(q,
    `SELECT max(sent_at) AS at FROM messages WHERE brand_id = $1 AND profile_id = $2 AND kind = 'marketing' AND status IN ('sent','delivered')`,
    [s.brandId, s.profileId]);
  const hoursSinceLastMarketing = last?.at ? (now.getTime() - new Date(last.at).getTime()) / 3_600_000 : null;

  const input: PreflightInput = {
    kind: s.kind,
    now,
    profile: { email: profile.email, consent: s.test ? 'subscribed' : profile.email_consent, timezone: profile.timezone ?? brand.timezone },
    suppression,
    brand: { status: brand.send_status, reviewApproved: brand.review_status === 'approved' },
    domain: domainFacts,
    hoursSinceLastMarketing: s.test ? null : hoursSinceLastMarketing,
    smartSendingHours: s.smartSendingHours,
    dailyCapacityRemaining: s.test ? null : await capacityRemaining(ctx, q, brand, domain, now),
    holdout: s.holdout,
    quietHours: s.test ? null : (brand.settings?.quietHours ?? null),
  };
  return { input, brand, profile, template, domain: domain! };
}

/** All sends, including active brands, have a conservative tenant cap plus a platform cap. */
async function dailyLimits(ctx: Ctx, q: Queryable, brand: any, domain: any, now: Date): Promise<DailyCapacityLimits> {
  const configured = Number(brand.settings?.dailySendLimit ?? ctx.cfg.defaultBrandDailySendLimit);
  let brandLimit = Math.min(Math.max(1, configured), ctx.cfg.maxBrandDailySendLimit);
  if (brand.send_status === 'warming') {
    const start = domain?.warmup_started_at ? new Date(domain.warmup_started_at) : now;
    const day = Math.floor((now.getTime() - start.getTime()) / 86_400_000);
    brandLimit = Math.min(brandLimit, warmupDailyCap(day));
  } else if (brand.send_status === 'throttled') {
    const avg = await one(q, `SELECT COALESCE(avg(sent), 0)::int AS a FROM deliverability_daily WHERE brand_id = $1 AND provider = 'all' AND day >= $2::date - 7 AND day < $2::date`,
      [brand.id, now.toISOString().slice(0, 10)]);
    brandLimit = Math.min(brandLimit, Math.max(500, Math.floor((avg?.a ?? 0) / 2)));
  }
  return { day: now.toISOString().slice(0, 10), brandId: brand.id, brandLimit, platformLimit: ctx.cfg.platformDailySendLimit };
}

async function capacityRemaining(ctx: Ctx, q: Queryable, brand: any, domain: any, now: Date): Promise<number> {
  return reservedCapacityRemaining(q, await dailyLimits(ctx, q, brand, domain, now));
}

function nextCapacityWindow(now: Date): Date {
  const until = new Date(now);
  until.setUTCHours(24, 5, 0, 0);
  return until;
}

/** Inbox preview text: a hidden span at the top of the body, padded so clients don't pull in body copy. */
function withPreheader(html: string, preheader: string | null): string {
  if (!preheader) return html;
  const esc = preheader.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
  const span = `<div style="display:none;max-height:0;overflow:hidden;opacity:0;mso-hide:all" aria-hidden="true">${esc}${'&#8203;&nbsp;'.repeat(40)}</div>`;
  return /<body[^>]*>/i.test(html) ? html.replace(/<body[^>]*>/i, (m) => m + span) : span + html;
}

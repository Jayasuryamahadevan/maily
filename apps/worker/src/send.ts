/**
 * The send pipeline. Every outbound email goes through `sendMessage()`:
 *
 *   claim (idempotency key + exclusive lease) → gather facts → preflight decide() → record decision
 *     → render → instrument links → compose + DKIM
 *     → [one tx: per-profile lock, smart-send re-check, reserve capacity, CAS → 'sending']
 *     → provider → record 'sent' + provider id → accounting (rollups, timeline) exactly once
 *
 * Delivery guarantee: AT MOST ONCE per idempotency key.
 * - The claim is exclusive: a caller owns the row only while it holds the current `claim_token`
 *   and lease, and every later status write is a compare-and-set on that token. Two concurrent
 *   callers with the same key can never both reserve capacity or both reach the provider; the
 *   loser returns 'duplicate', and a slow caller whose lease was taken over cannot regress a row.
 * - If a worker dies after handing the message to the provider but before recording it, a retry
 *   finds status 'sending' with an expired lease and marks it failed-ambiguous instead of
 *   resending. Ambiguous provider errors (timeouts/resets after hand-off) are treated the same.
 *   For marketing mail, a rare miss is far better than a duplicate (the "25 abandoned-cart
 *   emails" failure).
 * - Provider acceptance is persisted (status 'sent' + provider id + billing meter) in its own small
 *   write; the rollups and Received Email event follow in a transaction that clears
 *   `accounting_pending` exactly once, so a DB fault in between is completed idempotently by the
 *   retry path or the scheduler's accounting sweep, never double counted, never marked failed.
 */
import { randomUUID } from 'node:crypto';
import {
  decide, signToken, unseal, warmupDailyCap, monthKey, METRICS, smartSendingViolation,
  type Decision, type MessageKind, type PreflightInput,
} from '@relay/core';
import { one, many, suppressionFor, ingestEvent, bumpDaily, reserveDailyCapacityIn, releaseDailyCapacity, capacityRemaining as reservedCapacityRemaining,
  defaultTopic, topicPreference, type DailyCapacityLimits, type Queryable } from '@relay/db';
import { renderTemplate, renderSubject, instrumentHtml, composeMessage, ProviderError } from '@relay/mail';
import type { Ctx } from './context.js';

export interface SendSpec {
  brandId: string;
  profileId: string;
  kind: MessageKind;
  templateId: string;
  /** Send this exact version (pinned when a campaign was scheduled/approved) instead of the latest. */
  templateVersion?: number | null;
  /** Recipient-controlled marketing category. Null is reserved for legacy messages. */
  topicId?: string | null;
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

/** Lease for the pre-hand-off phase (facts, render, compose). A crashed claimant's row is re-claimable after it. */
const CLAIM_LEASE_SECONDS = 300;
/**
 * Lease once a row is 'sending'. Longer than any provider call can take (SMTP socket timeout 2m,
 * SES request timeout 30s), so an expired 'sending' lease reliably means the owner died.
 */
export const SENDING_LEASE_SECONDS = 900;

class LostClaim extends Error {}

export async function sendMessage(ctx: Ctx, s: SendSpec): Promise<SendOutcome> {
  const { db } = ctx;
  const now = ctx.now();
  const token = randomUUID();

  // 1. Claim the idempotency key exclusively.
  const claim = await claimMessage(ctx, s, token);
  if ('outcome' in claim) return claim;
  const { messageId, recordedTopicId } = claim;
  const lost = (): SendOutcome => ({ messageId, outcome: 'duplicate', reason: 'claim_lost' });

  // 2. Gather facts for the decision.
  // A retry must keep the category selected on its first attempt, even if a marketer later
  // changes the brand default. This makes the decision ledger and recipient choice stable.
  const spec = !s.topicId && recordedTopicId ? { ...s, topicId: recordedTopicId } : s;
  const facts = await gatherFacts(ctx, db.pool, spec, now, messageId);
  if ('missing' in facts) {
    if (!await recordDecision(db.pool, messageId, token, { outcome: 'skip', reason: 'no_email', checks: [{ name: `missing_${facts.missing}`, pass: false }] }, null)) return lost();
    return { messageId, outcome: 'skipped', reason: `missing_${facts.missing}` };
  }
  if (facts.topicId) await db.query(`UPDATE messages SET topic_id = COALESCE(topic_id, $2) WHERE id = $1 AND claim_token = $3`, [messageId, facts.topicId, token]);
  const decision = decide(facts.input);
  if (!await recordDecision(db.pool, messageId, token, decision, facts.profile.email)) return lost();
  if (decision.outcome === 'skip') return { messageId, outcome: 'skipped', reason: decision.reason };
  if (decision.outcome === 'defer') return { messageId, outcome: 'deferred', reason: decision.reason, until: decision.until };

  // 3. Render and compose.
  const { brand, profile, domain, template } = facts;
  const tok = (purpose: string, extra: Record<string, unknown> = {}) =>
    signToken({ b: s.brandId, m: messageId, p: s.profileId, ...extra }, ctx.cfg.signingKey, purpose);
  const unsubscribeUrl = `${ctx.cfg.trackingUrl}/u/${tok('unsub')}`;
  const preferencesUrl = `${ctx.cfg.trackingUrl}/p/${tok('preferences')}`;
  const renderCtx = {
    profile: { ...profile.properties, email: profile.email, first_name: profile.first_name, last_name: profile.last_name,
               phone: profile.phone, country: profile.country, external_id: profile.external_id },
    brand: { name: brand.name, postal_address: brand.postal_address ?? '' },
    event: s.eventContext ?? {},
    unsubscribe_url: unsubscribeUrl,
    preferences_url: preferencesUrl,
    view_in_browser_url: '#',
  };
  const rendered = await renderTemplate({ format: template.format, source: template.source, textSource: template.text_source }, renderCtx);
  const subject = await renderSubject(s.subject, renderCtx);
  const preheader = s.preheader ? await renderSubject(s.preheader, renderCtx) : null;
  // Topic choices are only useful when people can actually reach them. Authors may place the
  // Liquid variable wherever their design needs it; for older/custom templates that omit it we
  // append a small visible footer rather than silently shipping a preference centre nobody sees.
  const instrumented = instrumentHtml(withPreheader(withPreferencesFooter(rendered.html, preferencesUrl), preheader), {
    clickUrl: (i, url) => `${ctx.cfg.trackingUrl}/t/c/${tok('click', { u: url, i })}`,
    openPixelUrl: `${ctx.cfg.trackingUrl}/t/o/${tok('open')}.gif`,
    honeypotUrl: `${ctx.cfg.trackingUrl}/t/c/${tok('click', { u: `${ctx.cfg.webUrl}/`, i: -1, h: 1 })}`,
    skip: (url) => url.startsWith(`${ctx.cfg.trackingUrl}/u/`) || url.startsWith(`${ctx.cfg.trackingUrl}/p/`),
  });

  const fromEmail = s.fromEmail ?? brand.default_from_email;
  const fromDomain = fromEmail.split('@')[1]!;
  // VERP envelope sender for SMTP relays, whose bounces come back to our return-path domain.
  // SES sets the envelope MAIL FROM itself (the identity's custom MAIL FROM domain, aligned for
  // SPF) and reports bounces via SNS, correlated by the relay_message_id tag, so no VERP there.
  const returnPath = ctx.mail.name !== 'ses' && domain.return_path_domain ? `bounce+${messageId}@${domain.return_path_domain}` : undefined;
  const privateKey = await unseal(ctx.keys, domain.dkim_private_key_sealed);
  const composed = await composeMessage({
    from: { name: s.fromName ?? brand.default_from_name ?? brand.name, email: fromEmail },
    to: profile.email!,
    replyTo: brand.reply_to ?? undefined,
    subject,
    html: instrumented.html,
    text: withPreferenceText(rendered.text, preferencesUrl),
    messageId: `<${messageId}@${fromDomain}>`,
    relayMessageId: messageId,
    returnPath,
    listUnsubscribe: s.kind === 'marketing' ? { url: unsubscribeUrl } : undefined,
    feedbackId: `${s.source.campaignId ?? s.source.flowId ?? 'test'}:${s.brandId}:${s.kind}:${ctx.cfg.feedbackIdSender}`,
    dkim: { domainName: domain.domain, keySelector: domain.dkim_selector, privateKey },
  });

  // 4. The hand-off gate, in ONE transaction:
  //    a. per-profile advisory lock + smart-sending re-check that also counts in-flight 'sending'
  //       messages, so a concurrent campaign and flow to one profile cannot both pass the cap;
  //    b. reserve hard capacity (deliberately after rendering, so a broken template never burns a
  //       quota slot, and before the provider so replicas cannot exceed the daily ceiling);
  //    c. compare-and-set the row to 'sending' under our claim token.
  //    If c. fails (claim taken over), the whole transaction — including the reservation — rolls back.
  const reservation: DailyCapacityLimits | null = s.test ? null : await dailyLimits(ctx, db.pool, brand, domain, now);
  let gate: { ok: true } | { ok: false; decision: Decision };
  try {
    gate = await db.tx(async (tx) => {
      if (s.kind === 'marketing' && !s.test && s.smartSendingHours > 0) {
        await tx.query(`SELECT pg_advisory_xact_lock(hashtextextended($1, 0))`, [`relay:send:${s.brandId}:${s.profileId}`]);
        const hours = await hoursSinceLastMarketing(tx, s.brandId, s.profileId, messageId, now);
        const detail = smartSendingViolation(s.kind, s.smartSendingHours, hours);
        if (detail) {
          return { ok: false as const, decision: {
            outcome: 'skip' as const, reason: 'smart_sending' as const,
            checks: [...decision.checks.filter((c) => c.name !== 'smart_sending'), { name: 'smart_sending', pass: false, detail: `${detail}; re-checked at hand-off` }],
          } };
        }
      }
      if (reservation) {
        const reserved = await reserveDailyCapacityIn(tx, reservation);
        if (!reserved.ok) {
          return { ok: false as const, decision: {
            outcome: 'defer' as const, reason: 'daily_capacity', until: nextCapacityWindow(now),
            checks: [...decision.checks, { name: 'daily_capacity_reservation', pass: false, detail: `${reserved.exhausted} daily limit reached` }],
          } };
        }
      }
      const moved = await one(tx,
        `UPDATE messages SET status = 'sending', to_email = $3, subject = $4, claimed_until = now() + make_interval(secs => $5)
         WHERE id = $1 AND claim_token = $2 AND status IN ('queued','deferred') RETURNING id`,
        [messageId, token, profile.email, subject, SENDING_LEASE_SECONDS]);
      if (!moved) throw new LostClaim();
      return { ok: true as const };
    });
  } catch (e) {
    if (e instanceof LostClaim) return lost();
    throw e;
  }
  if (!gate.ok) {
    if (!await recordDecision(db.pool, messageId, token, gate.decision, profile.email)) return lost();
    return gate.decision.outcome === 'defer'
      ? { messageId, outcome: 'deferred', reason: gate.decision.reason, until: gate.decision.until }
      : { messageId, outcome: 'skipped', reason: gate.decision.outcome === 'skip' ? gate.decision.reason : undefined };
  }

  // 5. Hand off to the provider. Only the caller that won the CAS above gets here.
  let providerMessageId: string;
  try {
    const r = await ctx.mail.send({
      raw: composed.raw, from: fromEmail, to: profile.email!, returnPath, relayMessageId: messageId, brandId: s.brandId,
      tags: { brand_id: s.brandId, relay_message_id: messageId, kind: s.kind },
    });
    providerMessageId = r.providerMessageId;
  } catch (e) {
    const pe = e instanceof ProviderError ? e : null;
    const finish = (status: 'queued' | 'failed', error: string) => db.query(
      `UPDATE messages SET status = $3, error = $4, claim_token = NULL, claimed_until = NULL
       WHERE id = $1 AND claim_token = $2 AND status = 'sending'`, [messageId, token, status, error.slice(0, 1000)]);
    if (pe && !pe.ambiguous && pe.retryable) {
      // Definite, transient rejection (throttle / 4xx / never connected): safe to retry.
      await finish('queued', pe.message);
      if (reservation) await releaseDailyCapacity(db, reservation);
      throw e;
    }
    if (pe && !pe.ambiguous) {
      // Definite, permanent rejection: nothing was accepted, so the slot is returned.
      await finish('failed', pe.message);
      if (reservation) await releaseDailyCapacity(db, reservation);
      return { messageId, outcome: 'failed', reason: pe.message };
    }
    // Ambiguous (or an unexpected error from the provider layer): the provider may have
    // accepted it. Record the evidence, keep the capacity reserved, never resend.
    const msg = (e as Error)?.message ?? String(e);
    await finish('failed', msg.startsWith('ambiguous:') ? msg : `ambiguous: ${msg}`);
    return { messageId, outcome: 'failed', reason: 'ambiguous_provider_response' };
  }

  // 6. Persist acceptance first, in its own small write (with the idempotent billing meter).
  await withDbRetry(() => db.tx(async (tx) => {
    // Feedback may already have advanced the status (delivered/bounced) — keep that; 'failed'
    // here can only be a peer's ambiguous-after-crash marker on OUR token, which the truth overrides.
    const r = await one(tx,
      `UPDATE messages SET status = CASE WHEN status IN ('sending','failed') THEN 'sent' ELSE status END,
              error = CASE WHEN status = 'failed' THEN NULL ELSE error END,
              provider = $3, provider_message_id = $4, sent_at = $5, template_version = $6,
              accounting_pending = true, claim_token = NULL, claimed_until = NULL
       WHERE id = $1 AND claim_token = $2 RETURNING id`,
      [messageId, token, ctx.mail.name, providerMessageId, now, template.version]);
    if (!r) {
      ctx.log.error({ messageId }, 'send result could not be recorded: claim lost after provider acceptance');
      return;
    }
    // (brand, period, profile) is unique, so re-running this is harmless.
    if (!s.test && s.kind === 'marketing') {
      await tx.query(`INSERT INTO billing_usage (brand_id, period, profile_id) VALUES ($1,$2,$3) ON CONFLICT DO NOTHING`,
        [s.brandId, monthKey(now), s.profileId]);
    }
  }));

  // 7. Rollups + timeline, exactly once. A failure here throws so the job retries; the retry
  // finds the row 'sent' with accounting_pending and completes it (see claimMessage).
  await completeAccounting(ctx, s.brandId, messageId);
  return { messageId, outcome: 'sent' };
}

/**
 * Takes the exclusive claim for (brand, idempotency key), or explains why this caller must not
 * send. A row is claimable when it is new, or 'queued'/'deferred' with no live lease.
 */
async function claimMessage(ctx: Ctx, s: SendSpec, token: string): Promise<{ messageId: string; recordedTopicId: string | null } | SendOutcome> {
  const { db } = ctx;
  const inserted = await one(db.pool,
    `INSERT INTO messages (brand_id, profile_id, kind, campaign_id, flow_id, flow_run_id, flow_node, template_id, topic_id, idempotency_key, status, decision, subject,
                           claim_token, claimed_until)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,'queued','{}',$11,$12, now() + make_interval(secs => $13))
     ON CONFLICT (brand_id, idempotency_key) DO NOTHING RETURNING id, topic_id`,
    [s.brandId, s.profileId, s.kind, s.source.campaignId ?? null, s.source.flowId ?? null, s.source.flowRunId ?? null,
     s.source.flowNode ?? null, s.templateId, s.topicId ?? null, s.idempotencyKey, s.subject, token, CLAIM_LEASE_SECONDS]);
  if (inserted) return { messageId: inserted.id, recordedTopicId: inserted.topic_id ?? null };

  const taken = await one(db.pool,
    `UPDATE messages SET claim_token = $3, claimed_until = now() + make_interval(secs => $4)
     WHERE brand_id = $1 AND idempotency_key = $2 AND status IN ('queued','deferred')
       AND (claim_token IS NULL OR claimed_until IS NULL OR claimed_until < now())
     RETURNING id, topic_id`, [s.brandId, s.idempotencyKey, token, CLAIM_LEASE_SECONDS]);
  if (taken) return { messageId: taken.id, recordedTopicId: taken.topic_id ?? null };

  const ex = await one(db.pool,
    `SELECT id, status, accounting_pending, (claimed_until IS NULL OR claimed_until < now()) AS lease_expired
     FROM messages WHERE brand_id = $1 AND idempotency_key = $2`, [s.brandId, s.idempotencyKey]);
  if (!ex) throw new Error('idempotency claim vanished');
  const messageId: string = ex.id;
  if (ex.accounting_pending) {
    // Accepted by the provider, but the rollups/timeline write failed last time: finish it.
    await completeAccounting(ctx, s.brandId, messageId);
    return { messageId, outcome: 'duplicate', reason: 'accounting_completed' };
  }
  if (ex.status === 'sending') {
    if (!ex.lease_expired) return { messageId, outcome: 'duplicate', reason: 'in_flight' };
    // The owner died after (possibly) handing the message to the provider. The claim token is
    // left as is, so an owner that was merely slow can still record the real result.
    const marked = await db.query(
      `UPDATE messages SET status = 'failed', error = 'ambiguous: worker stopped mid-send; not retried to avoid duplicates'
       WHERE id = $1 AND brand_id = $2 AND status = 'sending' AND (claimed_until IS NULL OR claimed_until < now())`, [messageId, s.brandId]);
    if (marked.rowCount) return { messageId, outcome: 'failed', reason: 'ambiguous_after_crash' };
  }
  return { messageId, outcome: 'duplicate' };
}

/**
 * Writes the daily rollup and the Received Email timeline event for an accepted message, exactly
 * once: the row lock taken by clearing `accounting_pending` serializes concurrent completions,
 * and a rollback leaves the marker for the next attempt.
 */
export async function completeAccounting(ctx: Ctx, brandId: string, messageId: string): Promise<boolean> {
  return ctx.db.tx(async (tx) => {
    const m = await one(tx,
      `UPDATE messages SET accounting_pending = false WHERE brand_id = $1 AND id = $2 AND accounting_pending
       RETURNING profile_id, to_email, subject, campaign_id, flow_id, sent_at`, [brandId, messageId]);
    if (!m) return false;
    await bumpDaily(tx, brandId, m.to_email, 'sent', m.sent_at ? new Date(m.sent_at) : ctx.now());
    await ingestEvent(tx, brandId, {
      profile: { id: m.profile_id }, metric: METRICS.receivedEmail, source: 'relay', messageId, process: false,
      properties: { message_id: messageId, subject: m.subject, campaign_id: m.campaign_id ?? null, flow_id: m.flow_id ?? null },
    });
    return true;
  });
}

/** Scheduler sweep target: completes accounting left pending by a fault after provider acceptance. */
export async function sweepPendingAccounting(ctx: Ctx, brandId: string, limit = 500): Promise<number> {
  const rows = await many(ctx.db.pool,
    `SELECT id FROM messages WHERE brand_id = $1 AND accounting_pending AND sent_at < now() - interval '2 minutes' ORDER BY sent_at LIMIT $2`,
    [brandId, limit]);
  let done = 0;
  for (const r of rows) if (await completeAccounting(ctx, brandId, r.id)) done++;
  return done;
}

/** A few quick retries for the one write that must follow a provider acceptance. */
async function withDbRetry<T>(fn: () => Promise<T>, attempts = 3): Promise<T> {
  for (let i = 1; ; i++) {
    try { return await fn(); } catch (e) {
      if (i >= attempts) throw e;
      await new Promise((r) => setTimeout(r, 250 * i));
    }
  }
}

/**
 * Records a decision under our claim. Returns false if the claim was lost (another caller took
 * over an expired lease, or the row already left queued/deferred), in which case nothing changes.
 * Terminal outcomes (skip/defer) release the claim so a later retry can take it.
 */
async function recordDecision(q: Queryable, messageId: string, token: string, d: Decision, email: string | null): Promise<boolean> {
  const status = d.outcome === 'send' ? 'queued' : d.outcome === 'skip' ? 'skipped' : 'deferred';
  const r = await q.query(
    `UPDATE messages SET decision = $2, status = $3, skip_reason = $4, deferred_until = $5, to_email = COALESCE($6, to_email),
            claim_token = CASE WHEN $3 = 'queued' THEN claim_token END,
            claimed_until = CASE WHEN $3 = 'queued' THEN claimed_until END
     WHERE id = $1 AND claim_token = $7 AND status IN ('queued','deferred')`,
    [messageId, JSON.stringify(d), status, d.outcome === 'skip' ? d.reason : d.outcome === 'defer' ? d.reason : null,
     d.outcome === 'defer' ? d.until : null, email, token]);
  return (r.rowCount ?? 0) > 0;
}

/**
 * Hours since the last marketing email to this profile, counting messages still in flight
 * ('sending', timed from when they entered it) so concurrent sends see each other.
 */
async function hoursSinceLastMarketing(q: Queryable, brandId: string, profileId: string, excludeId: string | null, now: Date): Promise<number | null> {
  const last = await one(q,
    `SELECT max(CASE WHEN status = 'sending'
                     THEN COALESCE(claimed_until - make_interval(secs => $4), created_at)
                     ELSE sent_at END) AS at
     FROM messages WHERE brand_id = $1 AND profile_id = $2 AND kind = 'marketing'
       AND status IN ('sending','sent','delivered') AND id IS DISTINCT FROM $3::uuid`,
    [brandId, profileId, excludeId, SENDING_LEASE_SECONDS]);
  if (!last?.at) return null;
  return Math.max(0, (now.getTime() - new Date(last.at).getTime()) / 3_600_000);
}

async function gatherFacts(ctx: Ctx, q: Queryable, s: SendSpec, now: Date, messageId: string) {
  const brand = await one(q, `SELECT * FROM brands WHERE id = $1`, [s.brandId]);
  const profile = await one(q, `SELECT * FROM profiles WHERE brand_id = $1 AND id = $2`, [s.brandId, s.profileId]);
  const template = s.templateVersion
    ? await one(q, `SELECT format, source, text_source, version FROM template_versions WHERE brand_id = $1 AND template_id = $2 AND version = $3`, [s.brandId, s.templateId, s.templateVersion])
    : await one(q, `SELECT * FROM templates WHERE brand_id = $1 AND id = $2`, [s.brandId, s.templateId]);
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
  // All marketing messages are assigned an active topic. Legacy flows can omit a topic in
  // their stored definition; they deterministically use the brand default instead of bypassing
  // recipient-level preferences.
  const defaultMarketingTopic = s.kind === 'marketing' && !s.topicId ? await defaultTopic(q, s.brandId) : null;
  const topicId = s.kind === 'marketing' ? (s.topicId ?? defaultMarketingTopic?.id ?? null) : null;
  const topic = topicId ? await topicPreference(q, s.brandId, s.profileId, topicId) : null;
  const hoursSince = await hoursSinceLastMarketing(q, s.brandId, s.profileId, messageId, now);

  const input: PreflightInput = {
    kind: s.kind,
    now,
    profile: { email: profile.email, consent: s.test ? 'subscribed' : profile.email_consent, timezone: profile.timezone ?? brand.timezone },
    topic: s.kind !== 'marketing' || s.test ? null : topic
      ? { name: topic.name, subscribed: topic.preference_state === 'subscribed', available: true }
      : { name: s.topicId ? 'Selected subscription topic' : 'Default marketing topic', subscribed: false, available: false },
    suppression,
    brand: { status: brand.send_status, reviewApproved: brand.review_status === 'approved' },
    domain: domainFacts,
    hoursSinceLastMarketing: s.test ? null : hoursSince,
    smartSendingHours: s.smartSendingHours,
    dailyCapacityRemaining: s.test ? null : await capacityRemaining(ctx, q, brand, domain, now),
    holdout: s.holdout,
    quietHours: s.test ? null : (brand.settings?.quietHours ?? null),
  };
  return { input, brand, profile, template, domain: domain!, topicId };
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

function withPreferencesFooter(html: string, preferencesUrl: string): string {
  const escapedUrl = preferencesUrl.replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;');
  if (html.includes(preferencesUrl) || html.includes(escapedUrl)) return html;
  const footer = `<p style="margin:24px 0 0;font:12px/1.5 Arial,sans-serif;text-align:center"><a href="${escapedUrl}">Manage email preferences</a></p>`;
  return /<\/body\s*>/i.test(html) ? html.replace(/<\/body\s*>/i, `${footer}</body>`) : `${html}${footer}`;
}

function withPreferenceText(text: string, preferencesUrl: string): string {
  return text.includes(preferencesUrl) ? text : `${text.trimEnd()}\n\nManage email preferences: ${preferencesUrl}`;
}

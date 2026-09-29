/**
 * Flow helpers shared by the worker (live runs) and the API (dry-run simulation).
 *
 * `simulateFlow` walks a definition for one profile without sending or persisting anything:
 * conditions are evaluated against current data, delays and waits advance a simulated clock,
 * and every email step gets the same preflight `decide()` the send pipeline uses, so the trace
 * answers "would this email send, and if not why?" before a flow goes live.
 */
import {
  step, decide, mayEnter, matchValue, durationMs, validateFlow,
  type Check, type FlowDefinition, type PreflightInput, type PropertyFilter, type SegmentGroup,
} from '@relay/core';
import { one, type Queryable } from './client.js';
import { compileSegment } from './segment-sql.js';
import { suppressionFor } from './suppression.js';
import { defaultTopic, topicPreference } from './subscription-topics.js';

export async function profileMatches(q: Queryable, brandId: string, profileId: string, cond: SegmentGroup): Promise<boolean> {
  const c = compileSegment(cond, 3);
  const r = await one(q, `SELECT 1 AS ok FROM profiles p WHERE p.brand_id = $1 AND p.id = $2 AND ${c.sql}`, [brandId, profileId, ...c.params]);
  return !!r;
}

export const matchesWhere = (props: Record<string, unknown>, where: PropertyFilter[] | undefined, now: Date) =>
  (where ?? []).every((f) => matchValue(props[f.key], f.op, f.value, now));

/** One step of a trace, in the shape the UI renders for both simulations and real runs. */
export interface FlowTraceStep {
  at: string;
  nodeId: string | null;
  nodeType?: string;
  kind: 'enter' | 'wait' | 'wait_event' | 'goto' | 'send' | 'update' | 'exit' | 'reject';
  note?: string | null;
  next?: string | null;
  until?: string | null;
  messageId?: string | null;
  decision?: { outcome: 'send' | 'skip' | 'defer'; reason?: string | null; checks?: Check[] } | null;
}

export interface SimulateOptions {
  /** Enables the reentry check against this flow's real run history. */
  flowId?: string;
  triggerEvent?: { metric?: string; properties?: Record<string, unknown> };
  now?: Date;
  /** Mirrors the worker's RELAY_DEV_SKIP_DNS so local simulations match local sends. */
  skipDnsChecks?: boolean;
}

export interface SimulateResult {
  entered: boolean;
  rejection: string | null;
  /** Simulations always take the treated path; real entrants are held out at `holdoutPercent`. */
  holdout: false;
  holdoutPercent: number;
  steps: FlowTraceStep[];
  notes: string[];
}

const MAX_SIM_STEPS = 200;

/** Dry run. Throws a RelayError (invalid_request) for an invalid definition. */
export async function simulateFlow(q: Queryable, brandId: string, definition: unknown, profileId: string, opts: SimulateOptions = {}): Promise<SimulateResult> {
  const def: FlowDefinition = validateFlow(definition);
  const start = opts.now ?? new Date();
  const steps: FlowTraceStep[] = [];
  const notes: string[] = [];
  const holdoutPercent = def.holdoutPercent ?? 0;
  if (holdoutPercent > 0) notes.push(`${holdoutPercent}% of real entrants are held out (no emails) to measure lift; this simulation shows the treated path.`);
  const out = (entered: boolean, rejection: string | null): SimulateResult => ({ entered, rejection, holdout: false, holdoutPercent, steps, notes });
  const reject = (reason: string, note: string) => {
    steps.push({ at: start.toISOString(), nodeId: null, kind: 'reject', note });
    return out(false, reason);
  };

  const t = def.trigger;
  if (t.type === 'event' && opts.triggerEvent) {
    if (opts.triggerEvent.metric && opts.triggerEvent.metric !== t.metric) {
      return reject('trigger_metric_mismatch', `The flow is triggered by "${t.metric}", not "${opts.triggerEvent.metric}"`);
    }
    if (!matchesWhere(opts.triggerEvent.properties ?? {}, t.where, start)) {
      return reject('trigger_filter', 'The trigger event properties do not match the trigger filters');
    }
  }
  if (opts.flowId) {
    const last = await one(q, `SELECT started_at FROM flow_runs WHERE brand_id = $1 AND flow_id = $2 AND profile_id = $3 ORDER BY started_at DESC LIMIT 1`,
      [brandId, opts.flowId, profileId]);
    const guard = mayEnter(def.reentry, last ? new Date(last.started_at) : null, start);
    if (!guard.ok) return reject(guard.reason!, `Re-entry blocked by the "${def.reentry.mode}" policy (last entered ${new Date(last!.started_at).toISOString()})`);
  }
  if (def.profileFilter && !(await profileMatches(q, brandId, profileId, def.profileFilter))) {
    return reject('profile_filter', 'The profile does not match the flow’s entry filter');
  }
  steps.push({ at: start.toISOString(), nodeId: def.entry, kind: 'enter', note: 'Would enter the flow' });

  // Facts for preflight decisions, gathered once; the simulated clock moves on through the walk.
  const facts = await sendFacts(q, brandId, profileId, !!opts.skipDnsChecks);
  let lastMarketingAt: Date | null = facts.lastMarketingAt;
  notes.push('Daily send capacity is not simulated; a real send may be deferred when the brand’s daily cap is reached.');

  let node = def.entry;
  let now = start;
  const seed = Math.floor(Math.random() * 2 ** 31);
  for (let i = 0; i < MAX_SIM_STEPS && node; i++) {
    const n = def.nodes[node]!;
    const at = now.toISOString();
    if (n.type === 'delay') {
      now = new Date(now.getTime() + durationMs(n.duration));
      steps.push({ at, nodeId: node, nodeType: n.type, kind: 'wait', until: now.toISOString(), next: n.next, note: 'Delay treated as elapsed' });
      node = n.next; continue;
    }
    if (n.type === 'wait_for_event') {
      now = new Date(now.getTime() + durationMs(n.timeout));
      steps.push({ at, nodeId: node, nodeType: n.type, kind: 'wait_event', until: now.toISOString(), next: n.onTimeout,
        note: `Assumes "${n.metric}" does not happen, so the timeout path is taken` });
      node = n.onTimeout; continue;
    }
    let cond = false;
    if (n.type === 'condition') cond = await profileMatches(q, brandId, profileId, n.condition);
    const r = step(def, { node, seed }, { now, test: () => cond, eventArrived: false });
    if (r.kind === 'exit') {
      steps.push({ at, nodeId: node, nodeType: n.type, kind: 'exit', note: r.reason === 'exit_node' ? 'Exit step' : 'End of flow' });
      node = null; break;
    }
    if (r.kind === 'send') {
      const topicId = r.action.topicId ?? facts.defaultTopicId;
      const topic = topicId ? await topicPreference(q, brandId, profileId, topicId) : null;
      const d = decide({
        ...facts.input,
        now,
        topic: topic
          ? { name: topic.name, subscribed: topic.preference_state === 'subscribed', available: true }
          : { name: r.action.topicId ? 'Selected subscription topic' : 'Default marketing topic', subscribed: false, available: false },
        hoursSinceLastMarketing: lastMarketingAt ? (now.getTime() - lastMarketingAt.getTime()) / 3_600_000 : null,
        smartSendingHours: r.action.smartSendingHours ?? facts.defaultSmartSendingHours,
      });
      if (d.outcome === 'send') lastMarketingAt = now;
      steps.push({ at, nodeId: node, nodeType: n.type, kind: 'send', next: r.next, note: `Subject: ${r.action.subject}`,
        decision: { outcome: d.outcome, reason: 'reason' in d ? d.reason : null, checks: d.checks } });
      node = r.next; continue;
    }
    if (r.kind === 'update') {
      steps.push({ at, nodeId: node, nodeType: n.type, kind: 'update', next: r.next, note: `Would set ${Object.keys(r.set).join(', ')}` });
      node = r.next; continue;
    }
    if (r.kind === 'goto') {
      steps.push({ at, nodeId: node, nodeType: n.type, kind: 'goto', next: r.next,
        note: n.type === 'condition' ? `Condition is ${cond ? 'true' : 'false'} for this profile now` : r.note });
      node = r.next; continue;
    }
    // Delays/waits are handled above; any other result would be an interpreter change.
    node = null;
  }
  if (node === null && steps[steps.length - 1]?.kind !== 'exit') steps.push({ at: now.toISOString(), nodeId: null, kind: 'exit', note: 'End of flow' });
  return out(true, null);
}

async function sendFacts(q: Queryable, brandId: string, profileId: string, skipDns: boolean) {
  const brand = await one(q, `SELECT send_status, review_status, default_from_email, timezone, settings FROM brands WHERE id = $1`, [brandId]);
  const profile = await one(q, `SELECT email, email_consent, timezone FROM profiles WHERE brand_id = $1 AND id = $2`, [brandId, profileId]);
  const fromDomain = String(brand?.default_from_email ?? '').split('@')[1]?.toLowerCase() ?? '';
  const domain = await one(q,
    `SELECT status, last_check FROM sending_domains WHERE brand_id = $1 AND ($2 = domain::text OR $2 LIKE '%.' || domain::text)
     ORDER BY (status = 'verified') DESC, length(domain::text) DESC LIMIT 1`, [brandId, fromDomain]);
  const last = await one(q, `SELECT max(sent_at) AS at FROM messages WHERE brand_id = $1 AND profile_id = $2 AND kind = 'marketing' AND status IN ('sent','delivered')`, [brandId, profileId]);
  const input: Omit<PreflightInput, 'now' | 'hoursSinceLastMarketing' | 'smartSendingHours'> = {
    kind: 'marketing',
    profile: { email: profile?.email ?? null, consent: profile?.email_consent ?? 'never_subscribed', timezone: profile?.timezone ?? brand?.timezone },
    suppression: await suppressionFor(q, brandId, profile?.email ?? null),
    brand: { status: brand?.send_status ?? 'paused', reviewApproved: brand?.review_status === 'approved' },
    domain: domain ? { verified: skipDns || domain.status === 'verified', dmarcPresent: skipDns || !!domain.last_check?.dmarcPresent } : null,
    dailyCapacityRemaining: null,
    holdout: false,
    quietHours: brand?.settings?.quietHours ?? null,
  };
  return {
    input,
    lastMarketingAt: last?.at ? new Date(last.at) : null,
    defaultSmartSendingHours: Number(brand?.settings?.smartSendingHours ?? 16),
    defaultTopicId: (await defaultTopic(q, brandId))?.id ?? null,
  };
}

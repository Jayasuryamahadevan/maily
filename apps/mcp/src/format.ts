/**
 * Tool-result helpers: a short human/LLM-readable summary, plus the JSON payload as
 * `structuredContent` and (for clients that ignore structured content) as a second text block.
 * Payloads are bounded so one tool call cannot flood the model's context.
 */
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import { RelayApiError, type Page, type ProfileExplanation, type MessageDecision, type ExplainFlowRun } from '@relay/sdk';

export const MAX_ITEMS = 50;
const MAX_STRING = 4000;
const MAX_JSON_CHARS = 60_000;

export function capList<T>(items: T[], max = MAX_ITEMS): { items: T[]; truncated: number } {
  return items.length > max ? { items: items.slice(0, max), truncated: items.length - max } : { items, truncated: 0 };
}

/** Recursively shortens long strings and arrays. */
export function bound(v: unknown, maxString = MAX_STRING, maxItems = MAX_ITEMS, depth = 0): unknown {
  if (typeof v === 'string') return v.length > maxString ? `${v.slice(0, maxString)}… [truncated ${v.length - maxString} chars]` : v;
  if (depth > 12 || v === null || typeof v !== 'object') return v;
  if (Array.isArray(v)) {
    const out = v.slice(0, maxItems).map((x) => bound(x, maxString, maxItems, depth + 1));
    if (v.length > maxItems) out.push(`… ${v.length - maxItems} more items omitted`);
    return out;
  }
  const o: Record<string, unknown> = {};
  for (const [k, x] of Object.entries(v)) o[k] = bound(x, maxString, maxItems, depth + 1);
  return o;
}

export function ok(summary: string, data?: unknown, o: { maxString?: number } = {}): CallToolResult {
  if (data === undefined) return { content: [{ type: 'text', text: summary }] };
  let payload = bound(data, o.maxString ?? MAX_STRING);
  let json = JSON.stringify(payload);
  if (json.length > MAX_JSON_CHARS) {
    payload = bound(data, 500, 20);
    json = JSON.stringify(payload);
  }
  if (json.length > MAX_JSON_CHARS) {
    payload = { truncated: true, note: 'Result too large to return in full; narrow the request.', preview: json.slice(0, MAX_JSON_CHARS) };
  }
  const structured = payload !== null && typeof payload === 'object' && !Array.isArray(payload)
    ? (payload as Record<string, unknown>)
    : { data: payload };
  return {
    content: [{ type: 'text', text: summary }, { type: 'text', text: JSON.stringify(structured) }],
    structuredContent: structured,
  };
}

export function fail(message: string, data?: Record<string, unknown>): CallToolResult {
  return {
    isError: true,
    content: [{ type: 'text', text: message }],
    ...(data ? { structuredContent: bound(data) as Record<string, unknown> } : {}),
  };
}

const HINTS: Record<string, string> = {
  forbidden: 'The API key lacks the scope for this action. Ask a human to do it in the Relay UI or to grant the scope; do not retry.',
  unauthorized: 'The API key is invalid, expired or revoked.',
  not_found: 'Check the id (list the resource first to find valid ids).',
  invalid_request: 'Fix the input using the error details and try again.',
  conflict: 'The resource is in a state that does not allow this (e.g. not a draft), or an idempotency key was reused with a different body.',
  rate_limited: 'Rate limit hit even after automatic retries; wait before trying again.',
  preflight_failed: 'The campaign failed preflight (see details.blocking). Fix the blocking issues, re-run campaign_preflight, then try again.',
  blocked: 'Relay blocked this action for compliance or deliverability reasons. Explain the reason to the user; do not try to work around it.',
};

/** Converts any thrown error into an MCP tool error. Never includes stack traces. */
export function toToolError(err: unknown): CallToolResult {
  if (err instanceof RelayApiError) {
    const hint = HINTS[err.code];
    return fail(
      `Relay API error ${err.status} ${err.code}: ${err.message}${hint ? `\nHint: ${hint}` : ''}`,
      { error: { status: err.status, code: err.code, message: err.message, ...(err.details !== undefined ? { details: err.details } : {}) } },
    );
  }
  if (err && typeof err === 'object' && 'code' in err && 'message' in err && typeof (err as { code: unknown }).code === 'string') {
    // RelayError from @relay/core (local validation).
    const e = err as { code: string; message: string; details?: unknown };
    return fail(`${e.code}: ${e.message}`, { error: { code: e.code, message: e.message, details: e.details } });
  }
  const msg = err instanceof Error ? err.message : String(err);
  return fail(`Unexpected error: ${msg.split('\n')[0]}`);
}

export function pageResult<T>(noun: string, page: Page<T>, line: (x: T) => string, map: (x: T) => unknown = (x) => x): CallToolResult {
  const { items, truncated } = capList(page.data);
  const more = page.nextCursor ? `\nMore results available: pass cursor "${page.nextCursor}".` : '';
  const lines = items.map((x) => `- ${line(x)}`).join('\n');
  const summary = `${page.data.length} ${noun}${page.data.length === 1 ? '' : 's'}${truncated ? ` (showing first ${items.length})` : ''}.${lines ? `\n${lines}` : ''}${more}`;
  return ok(summary, { data: items.map(map), nextCursor: page.nextCursor ?? null, ...(truncated ? { omitted: truncated } : {}) });
}

export const pct = (x: number | null | undefined, digits = 2) =>
  x === null || x === undefined || Number.isNaN(x) ? 'n/a' : `${(x * 100).toFixed(digits)}%`;

// ---------- explain ----------

function describeDecision(d: MessageDecision): string {
  const what = d.subject ? `"${d.subject}"` : `message ${d.messageId}`;
  const via = d.flowName || d.flowId
    ? `flow ${d.flowName ?? d.flowId}${d.nodeId ? ` / node ${d.nodeId}` : ''}`
    : d.campaignName || d.campaignId ? `campaign ${d.campaignName ?? d.campaignId}` : d.source;
  const failed = (d.checks ?? []).filter((c) => !c.pass);
  const detail = failed.map((c) => `${c.name}${c.detail ? ` (${c.detail})` : ''}`).join('; ');
  switch (d.outcome) {
    case 'send':
      return `SENT ${what} via ${via} at ${d.decidedAt}${d.status ? ` [delivery: ${d.status}]` : ''}`;
    case 'skip':
      return `SKIPPED ${what} via ${via} at ${d.decidedAt}: reason ${d.reason ?? 'unknown'}${detail ? ` — ${detail}` : ''}`;
    case 'defer':
      return `DEFERRED ${what} via ${via} at ${d.decidedAt}${d.deferredUntil ? ` until ${d.deferredUntil}` : ''}: ${d.reason ?? ''}${detail ? ` — ${detail}` : ''}`;
    default:
      return `${String(d.outcome).toUpperCase()} ${what} via ${via} at ${d.decidedAt}`;
  }
}

function describeRun(r: ExplainFlowRun): string {
  const steps = r.steps ?? [];
  const last = steps.slice(-3).map((s) => `${s.node ?? '∅'}:${s.kind}${s.note ? ` (${s.note})` : ''}`).join(' → ');
  return `Flow ${r.flowName ?? r.flowId} run ${r.id}: ${r.status}${r.holdout ? ' [HOLDOUT: no sends by design]' : ''}` +
    `${r.exitReason ? `, exit reason ${r.exitReason}` : ''}${r.currentNode ? `, at node ${r.currentNode}` : ''}` +
    `${r.nextRunAt ? `, next step ${r.nextRunAt}` : ''}, started ${r.startedAt}${r.finishedAt ? `, finished ${r.finishedAt}` : ''}${last ? `; last steps: ${last}` : ''}`;
}

export interface ExplainFilter { flowId?: string; campaignId?: string; limit?: number }

/** Condenses the explain payload into a readable diagnosis while keeping the evidence. */
export function summarizeExplanation(x: ProfileExplanation, f: ExplainFilter = {}) {
  const limit = Math.min(f.limit ?? 20, MAX_ITEMS);
  const decisions = (x.decisions ?? [])
    .filter((d) => (!f.flowId || d.flowId === f.flowId) && (!f.campaignId || d.campaignId === f.campaignId))
    .slice(0, limit);
  const runs = (x.flowRuns ?? []).filter((r) => !f.flowId || r.flowId === f.flowId).slice(0, limit);
  const rejections = (x.entryRejections ?? []).filter((r) => !f.flowId || r.flowId === f.flowId).slice(0, limit);

  const lines: string[] = [];
  const p = x.profile;
  if (p) {
    lines.push(`Profile ${p.email ?? p.id ?? ''}: consent ${p.emailConsent ?? 'unknown'}${p.suppression ? `, SUPPRESSED (${p.suppression.reason} since ${p.suppression.createdAt})` : ', not suppressed'}.`);
  }
  const skipCounts: Record<string, number> = {};
  for (const d of decisions) if (d.outcome !== 'send') skipCounts[String(d.reason ?? d.outcome)] = (skipCounts[String(d.reason ?? d.outcome)] ?? 0) + 1;
  const sent = decisions.filter((d) => d.outcome === 'send').length;
  lines.push(`Message decisions (${decisions.length} shown): ${sent} sent, ${decisions.length - sent} not sent${Object.keys(skipCounts).length ? ` (${Object.entries(skipCounts).map(([k, v]) => `${k}×${v}`).join(', ')})` : ''}.`);
  for (const d of decisions) lines.push(`- ${describeDecision(d)}`);
  if (runs.length) {
    lines.push(`Flow runs (${runs.length}):`);
    for (const r of runs) lines.push(`- ${describeRun(r)}`);
  } else lines.push('No flow runs for this profile' + (f.flowId ? ' in that flow.' : '.'));
  if (rejections.length) {
    lines.push(`Flow entry rejections (${rejections.length}): the profile triggered these flows but was not admitted:`);
    for (const r of rejections) lines.push(`- ${r.flowName ?? r.flowId} at ${r.at}: ${r.reason}`);
  }
  if (!decisions.length && !runs.length && !rejections.length) {
    lines.push('Nothing recorded: the profile never triggered a flow or campaign decision. Check the flow trigger (metric name is case-sensitive), the profileFilter, and that the flow is live.');
  }
  return {
    summary: lines.join('\n'),
    data: {
      profile: p ?? null,
      decisions: decisions.map((d) => ({ ...d, checks: d.checks })),
      flowRuns: runs.map((r) => ({ ...r, steps: (r.steps ?? []).slice(-15) })),
      entryRejections: rejections,
    },
  };
}

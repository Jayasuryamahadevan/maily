/**
 * Relay MCP server: exposes a brand's Relay workspace to AI agents.
 *
 * Safety model (docs/ARCHITECTURE.md §8, "Compromised or over-eager AI agent"):
 *  - Tools are registered only when the API key holds every scope the tool needs, so an agent
 *    never even sees capabilities it cannot use.
 *  - There is no tool that activates a flow, approves, resumes or cancels a campaign, erases or unsubscribes a
 *    profile, removes a suppression or overrides a deliverability pause. Those stay human-only.
 *  - `request_campaign_send` goes through the API's schedule endpoint: without `campaigns:send`
 *    the campaign becomes `pending_approval` and a human approves it in the UI.
 *  - The API is the enforcement point; this server only narrows what is offered.
 */
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import type { AuthInfo } from '@modelcontextprotocol/sdk/server/auth/types.js';
import type { CallToolResult, ToolAnnotations } from '@modelcontextprotocol/sdk/types.js';
import { z } from 'zod';
import {
  DEFAULT_BREAKER, METRICS, validateFlow, validateSegment,
  type FlowDefinition, type Scope, type SegmentGroup,
} from '@relay/core';
import type { BrandClient, FlowTraceStep, ProfileSummary, RelayClient } from '@relay/sdk';
import { flowDslMarkdown, segmentDslMarkdown } from './docs.js';
import { MAX_ITEMS, capList, fail, ok, pageResult, pct, summarizeExplanation, toToolError } from './format.js';

export interface ToolExtra { authInfo?: AuthInfo; signal?: AbortSignal }
export type ClientResolver = (extra: ToolExtra) => RelayClient;

export interface CreateRelayMcpServerOptions {
  /** A client, or a per-request resolver (HTTP mode passes each request's bearer key through). */
  client: RelayClient | ClientResolver;
  brandId: string;
  scopes: readonly string[];
  name?: string;
  version?: string;
}

/** Scopes each tool needs. A tool is registered only if the key holds all of them. */
export const TOOL_SCOPES = {
  whoami: [],
  search_profiles: ['profiles:read'],
  get_profile: ['profiles:read'],
  explain_profile: ['profiles:read'],
  profile_timeline: ['profiles:read'],
  list_segments: ['segments:read'],
  preview_segment: ['segments:read'],
  create_segment: ['segments:write'],
  list_templates: ['templates:read'],
  get_template: ['templates:read'],
  create_template: ['templates:write'],
  render_template: ['templates:read'],
  list_campaigns: ['campaigns:read'],
  create_campaign_draft: ['campaigns:write'],
  campaign_preflight: ['campaigns:read'],
  request_campaign_send: ['campaigns:write'],
  campaign_report: ['campaigns:read'],
  list_flows: ['flows:read'],
  get_flow: ['flows:read'],
  validate_flow: ['flows:read'],
  create_flow_draft: ['flows:write'],
  simulate_flow: ['flows:read', 'profiles:read'],
  flow_report: ['flows:read', 'reports:read'],
  flow_library: ['flows:read'],
  operating_brief: ['reports:read', 'campaigns:read', 'flows:read', 'deliverability:read', 'settings:read'],
  revenue_opportunities: ['reports:read', 'flows:read'],
  integration_health: ['settings:read'],
  deliverability_status: ['deliverability:read'],
  attribution_report: ['reports:read'],
  billing_usage: ['reports:read'],
  track_event: ['events:write'],
} as const satisfies Record<string, readonly Scope[]>;
export type ToolName = keyof typeof TOOL_SCOPES;

export const toolsForScopes = (scopes: readonly string[]): ToolName[] =>
  (Object.keys(TOOL_SCOPES) as ToolName[]).filter((t) => TOOL_SCOPES[t].every((s: Scope) => scopes.includes(s)));

const READ: ToolAnnotations = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false };
const DRAFT: ToolAnnotations = { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false };

// ---------- shared input schemas ----------

const limit = (def: number) => z.number().int().min(1).max(MAX_ITEMS).default(def).describe(`Max items to return (1-${MAX_ITEMS}, default ${def}).`);
const cursor = z.string().optional().describe('Pagination cursor from a previous result\'s nextCursor.');
const profileSel = {
  profileId: z.string().optional().describe('Relay profile id. Provide this or email.'),
  email: z.string().email().optional().describe('Profile email address (exact match). Provide this or profileId.'),
};
const days = z.number().int().min(1).max(365).default(30).describe('Look-back window in days (default 30).');
const segmentDefinition = z.record(z.string(), z.unknown()).describe(
  'Segment definition (SegmentGroup JSON): root must be {"all":[...]}, {"any":[...]} or {"not":{...}}. Read resource relay://docs/segment-dsl for the full grammar and examples.');
const flowDefinition = z.record(z.string(), z.unknown()).describe(
  'FlowDefinition JSON: {trigger, entry, nodes, reentry, profileFilter?, exitOn?, holdoutPercent?}. A send_email node may include topicId; omit it for the brand default marketing topic. Read resource relay://docs/flow-dsl for the grammar, defaults and examples.');
const audienceRef = z.object({ type: z.enum(['list', 'segment']), id: z.string().min(1) });

const INSTRUCTIONS = `Relay is an email marketing platform where every send, skip and attributed dollar is a recorded decision.
You are connected to ONE brand. Use these tools to investigate ("why didn't Jane get the cart email?" → explain_profile), to analyse reports, and to DRAFT segments, templates, campaigns and flows.
You cannot activate flows or send campaigns directly: request_campaign_send submits a campaign for sending and, unless the key has the campaigns:send scope, a human must approve it in the Relay UI. Flows you create stay drafts until a human activates them.
Before authoring definitions read relay://docs/segment-dsl and relay://docs/flow-dsl. Always validate and preview/simulate before proposing.
To find where the brand is leaving revenue on the table, call revenue_opportunities: every item carries its evidence, and any money figure is labelled as a fact (value at stake), a planning scenario (with its formula) or measured results. Never present a scenario as a forecast. To act, draft the suggested library flow (flow_library + create_flow_draft) or a campaign; a human activates or approves it.
For a broad operational diagnosis, call operating_brief first, then use the linked source-specific tools to investigate any blocker or attention item. The brief is evidence only and never replaces campaign preflight.
Before relying on Shopify-based reports or customer events, call integration_health. A quiet store is not unhealthy by itself; only durable connection, initial-sync and reconciliation evidence decides readiness.
Engagement numbers exclude machine opens (Apple MPP) and bot clicks; do not recommend strategies based on raw opens. Never suggest buying lists, hiding unsubscribe links or evading spam filters.
All actions are recorded in the brand's audit log under this API key.`;

export function createRelayMcpServer(opts: CreateRelayMcpServerOptions): McpServer {
  const server = new McpServer(
    { name: opts.name ?? 'relay', version: opts.version ?? '0.1.0' },
    { instructions: INSTRUCTIONS },
  );
  const granted = opts.scopes;
  const available = new Set(toolsForScopes(granted));
  const getClient: ClientResolver = typeof opts.client === 'function' ? opts.client : () => opts.client as RelayClient;
  const brandId = opts.brandId;

  type Ctx = { api: BrandClient; client: RelayClient; extra: ToolExtra };
  function tool<S extends z.ZodRawShape>(
    name: ToolName,
    def: { title: string; description: string; input: S; annotations: ToolAnnotations },
    handler: (args: z.infer<z.ZodObject<S>>, ctx: Ctx) => Promise<CallToolResult>,
  ): void {
    if (!available.has(name)) return;
    const cb = async (args: z.infer<z.ZodObject<S>>, extra: ToolExtra): Promise<CallToolResult> => {
      try {
        const client = getClient(extra);
        return await handler(args, { api: client.brand(brandId), client, extra });
      } catch (err) {
        return toToolError(err);
      }
    };
    server.registerTool(
      name,
      { title: def.title, description: def.description, inputSchema: def.input, annotations: { title: def.title, ...def.annotations } },
      cb as never,
    );
  }

  async function resolveProfile(api: BrandClient, a: { profileId?: string; email?: string }): Promise<string | CallToolResult> {
    if (a.profileId) return a.profileId;
    if (!a.email) return fail('Provide profileId or email.');
    const page = await api.profiles.search(a.email, { limit: 5 });
    const exact = page.data.find((p) => p.email?.toLowerCase() === a.email!.toLowerCase());
    if (!exact) return fail(`No profile with email ${a.email} in this brand.`);
    return exact.id;
  }

  const profileLine = (p: ProfileSummary & { suppression?: { reason: string } | null }) =>
    `${p.id} ${p.email ?? '(no email)'}${p.firstName || p.lastName ? ` (${[p.firstName, p.lastName].filter(Boolean).join(' ')})` : ''} consent=${p.emailConsent}${p.suppression ? ` SUPPRESSED:${p.suppression.reason}` : ''}`;

  // ---------------- identity ----------------

  tool('whoami', {
    title: 'Who am I',
    description: 'Shows which Relay principal (API key) this session uses, its brand, its scopes, and which Relay tools are unavailable because a scope is missing. Use first when unsure what you are allowed to do. Read-only.',
    input: {},
    annotations: READ,
  }, async (_a, { client }) => {
    const w = await client.whoami();
    const unavailable = (Object.keys(TOOL_SCOPES) as ToolName[]).filter((t) => !available.has(t))
      .map((t) => ({ tool: t, missingScopes: TOOL_SCOPES[t].filter((s: Scope) => !granted.includes(s)) }));
    const p = w.principal;
    const who = p.type === 'api_key' ? `${p.isAgent ? 'agent' : ''} API key ${p.keyId} (audit actor: ${p.isAgent ? 'agent' : 'key'}:${p.keyId})` : `user ${p.userId}`;
    const brands = w.orgs.flatMap((o) => o.brands).filter((b) => b.id === brandId);
    const b = brands[0];
    const summary = [
      `Principal: ${who.trim()}.`,
      `Brand: ${b ? `${b.name} (${b.id}), send status ${b.sendStatus}, review ${b.reviewStatus}` : brandId}.`,
      `Scopes: ${granted.join(', ') || '(none)'}.`,
      granted.includes('campaigns:send')
        ? 'This key CAN send campaigns without human approval (campaigns:send).'
        : 'Campaign sends require human approval (no campaigns:send scope).',
      unavailable.length ? `Unavailable tools: ${unavailable.map((u) => `${u.tool} (needs ${u.missingScopes.join('+')})`).join(', ')}.` : 'All Relay tools are available.',
    ].join('\n');
    return ok(summary, { principal: p, brandId, brand: b ?? null, scopes: granted, unavailableTools: unavailable });
  });

  // ---------------- profiles ----------------

  tool('search_profiles', {
    title: 'Search profiles',
    description: 'Searches the brand\'s profiles (contacts) by email, name or external id and returns id, email, consent state and suppression. Use to find a profile id before get_profile/explain_profile. Read-only; does not return events.',
    input: { query: z.string().optional().describe('Text to match against email, name or external id. Omit to list recent profiles.'), limit: limit(20), cursor },
    annotations: READ,
  }, async (a, { api }) => pageResult('profile', await api.profiles.list({ q: a.query, limit: a.limit, cursor: a.cursor }), profileLine));

  tool('get_profile', {
    title: 'Get profile',
    description: 'Returns one profile: contact fields, custom properties, email consent (state, source, time), suppression, and list/segment memberships. Use to check whether someone is subscribed or suppressed. Read-only. For WHY a message did or did not go out, use explain_profile instead.',
    input: profileSel,
    annotations: READ,
  }, async (a, { api }) => {
    const id = await resolveProfile(api, a);
    if (typeof id !== 'string') return id;
    const p = await api.profiles.get(id);
    return ok(`${profileLine(p)}\nLists: ${p.lists.map((l) => l.name).join(', ') || 'none'}. Segments: ${p.segments.map((s) => s.name).join(', ') || 'none'}.`, p);
  });

  tool('explain_profile', {
    title: 'Explain profile (why did/didn\'t they get a message)',
    description: 'THE diagnostic tool. Answers "why did (or didn\'t) this person get an email?" from Relay\'s decision ledger: for recent messages, every preflight check and its outcome (sent / skipped with reason such as suppressed, not_subscribed, smart_sending, holdout, domain_unverified / deferred for quiet hours or daily cap), each flow run with its step trace and exit reason, and flow entry rejections (re-entry window, profile filter). Optionally filter to one flow or campaign. Read-only; it explains, it cannot resend.',
    input: {
      ...profileSel,
      flowId: z.string().optional().describe('Only show decisions and runs for this flow.'),
      campaignId: z.string().optional().describe('Only show decisions for this campaign.'),
      limit: limit(20),
    },
    annotations: READ,
  }, async (a, { api }) => {
    const id = await resolveProfile(api, a);
    if (typeof id !== 'string') return id;
    const x = await api.profiles.explain(id);
    const s = summarizeExplanation(x, { flowId: a.flowId, campaignId: a.campaignId, limit: a.limit });
    return ok(s.summary, s.data);
  });

  tool('profile_timeline', {
    title: 'Profile timeline',
    description: 'Lists a profile\'s recent activity, newest first: events (orders, checkouts, product views, clicks; machine opens and bot clicks are flagged) and messages received. Use to see what someone actually did. Read-only.',
    input: { ...profileSel, limit: limit(30) },
    annotations: READ,
  }, async (a, { api }) => {
    const id = await resolveProfile(api, a);
    if (typeof id !== 'string') return id;
    const page = await api.profiles.timeline(id, { limit: a.limit });
    return pageResult('timeline item', page, (t) => {
      const d = t.detail ?? {};
      const status = t.kind === 'message' && typeof d.status === 'string' ? ` [${d.status}${typeof d.skipReason === 'string' ? `: ${d.skipReason}` : ''}]` : '';
      return `${t.at} ${t.kind}: ${t.title}${t.machine ? ' (machine/bot, excluded from engagement)' : ''}${status}`;
    });
  });

  // ---------------- segments ----------------

  tool('list_segments', {
    title: 'List segments',
    description: 'Lists the brand\'s segments with member counts, evaluation status and whether they are time-relative. Read-only.',
    input: { limit: limit(50), cursor },
    annotations: READ,
  }, async (a, { api }) => pageResult('segment', await api.segments.list(a),
    (s) => `${s.id} "${s.name}" members=${s.memberCount} status=${s.evalStatus}${s.timeRelative ? ' (time-relative)' : ''}`));

  tool('preview_segment', {
    title: 'Preview segment definition',
    description: 'Dry-runs a segment definition: validates it, then returns how many profiles match now plus up to 10 sample profiles and the query time. Nothing is saved. Always use this before create_segment or before using a condition in a flow.',
    input: { definition: segmentDefinition },
    annotations: READ,
  }, async (a, { api }) => {
    const def = validateSegment(a.definition) as SegmentGroup;
    const r = await api.segments.preview(def);
    return ok(`${r.count} profiles match (evaluated in ${r.ms} ms). Sample: ${r.sample.map((p) => p.email ?? p.id).join(', ') || 'none'}.`, r);
  });

  tool('create_segment', {
    title: 'Create segment',
    description: 'Saves a new segment from a validated definition. Membership is computed in the background. Creating a segment sends nothing and changes no profile. Preview first with preview_segment. Does not update or delete existing segments.',
    input: { name: z.string().min(1).max(200).describe('Human-readable segment name.'), definition: segmentDefinition },
    annotations: DRAFT,
  }, async (a, { api }) => {
    const def = validateSegment(a.definition) as SegmentGroup;
    const s = await api.segments.create({ name: a.name, definition: def });
    return ok(`Created segment ${s.id} "${s.name}". Membership is being computed (status ${s.evalStatus}).`, s);
  });

  // ---------------- templates ----------------

  tool('list_templates', {
    title: 'List templates',
    description: 'Lists the brand\'s email templates (id, name, format, version). Source is omitted; use get_template for it. Read-only.',
    input: { limit: limit(50), cursor },
    annotations: READ,
  }, async (a, { api }) => pageResult('template', await api.templates.list(a),
    (t) => `${t.id} "${t.name}" ${t.format}${t.version ? ` v${t.version}` : ''}`,
    ({ source: _s, textSource: _t, ...rest }) => rest));

  tool('get_template', {
    title: 'Get template',
    description: 'Returns a template including its MJML/HTML source (Liquid tags: {{ profile.first_name | default: "there" }}, {{ unsubscribe_url }}, brand.*, event.*). Read-only.',
    input: { templateId: z.string().min(1) },
    annotations: READ,
  }, async (a, { api }) => {
    const t = await api.templates.get(a.templateId);
    return ok(`Template ${t.id} "${t.name}" (${t.format}, ${t.source.length} chars of source).`, { ...t, source: t.source.slice(0, 50_000) }, { maxString: 50_000 });
  });

  tool('create_template', {
    title: 'Create template',
    description: 'Creates a new email template (MJML or HTML with Liquid) and immediately renders it to report compliance/quality warnings (missing unsubscribe link or postal address, image-only, >102KB Gmail clipping). Sends nothing. The template must include {{ unsubscribe_url }} for marketing use. Does not modify existing templates.',
    input: {
      name: z.string().min(1).max(200),
      format: z.enum(['mjml', 'html']).describe('Prefer mjml for responsive email.'),
      source: z.string().min(1).max(500_000).describe('Template source with Liquid tags.'),
      textSource: z.string().max(100_000).optional().describe('Optional plain-text version.'),
    },
    annotations: DRAFT,
  }, async (a, { api }) => {
    const t = await api.templates.create(a);
    let warnings: string[] | null;
    try { warnings = (await api.templates.render({ templateId: t.id })).warnings; } catch { warnings = null; }
    const w = warnings === null ? 'Render check unavailable; run render_template.' : warnings.length ? `Warnings: ${warnings.join('; ')}` : 'No render warnings.';
    return ok(`Created template ${t.id} "${t.name}". ${w}`, { template: { id: t.id, name: t.name, format: t.format, version: t.version }, warnings });
  });

  tool('render_template', {
    title: 'Render template',
    description: 'Renders a saved template (templateId) or ad-hoc source, optionally personalised for a profile, and returns subject, HTML, text and warnings (missing unsubscribe link, missing postal address, image-only, size over Gmail\'s 102KB clip, dark-mode risks). Use to QA content before a campaign or flow. Sends nothing.',
    input: {
      templateId: z.string().optional(),
      source: z.string().max(500_000).optional().describe('Ad-hoc source instead of templateId.'),
      format: z.enum(['mjml', 'html']).optional(),
      profileId: z.string().optional().describe('Render with this profile\'s data.'),
      subject: z.string().optional().describe('Subject line (Liquid allowed) to render too.'),
      includeHtml: z.boolean().default(false).describe('Return the rendered HTML (up to 20k chars). Default false: only text, subject, size and warnings.'),
    },
    annotations: READ,
  }, async (a, { api }) => {
    if (!a.templateId && !a.source) return fail('Provide templateId or source.');
    const { includeHtml, ...req } = a;
    const r = await api.templates.render(req);
    const size = Buffer.byteLength(r.html, 'utf8');
    return ok(
      `${r.subject !== null ? `Subject: ${r.subject}\n` : ''}HTML size: ${(size / 1024).toFixed(1)} KB${size > 102 * 1024 ? ' (over Gmail 102KB clip limit!)' : ''}\n${r.warnings.length ? `Warnings:\n${r.warnings.map((w) => `- ${w}`).join('\n')}` : 'No warnings.'}`,
      { subject: r.subject, htmlBytes: size, warnings: r.warnings, text: r.text, ...(includeHtml ? { html: r.html.slice(0, 20_000) } : {}) },
      { maxString: 20_000 },
    );
  });

  // ---------------- campaigns ----------------

  tool('list_campaigns', {
    title: 'List campaigns',
    description: 'Lists campaigns with status (draft, pending_approval, scheduled, sending, sent, paused, cancelled). Read-only.',
    input: { status: z.string().optional().describe('Filter by status.'), limit: limit(50), cursor },
    annotations: READ,
  }, async (a, { api }) => pageResult('campaign', await api.campaigns.list(a),
    (c) => `${c.id} "${c.name}" ${c.status}${c.sendAt ? ` sendAt=${c.sendAt}` : ''} subject="${c.subject}"`));

  tool('create_campaign_draft', {
    title: 'Create campaign draft',
    description: 'Creates a campaign in DRAFT status: template, subject, audience (include/exclude lists and segments), smart sending and holdout. It sends nothing and schedules nothing. Next: campaign_preflight, then request_campaign_send. The subject must honestly reflect the content (CAN-SPAM).',
    input: {
      name: z.string().min(1).max(200),
      templateId: z.string().min(1),
      subject: z.string().min(1).max(250),
      preheader: z.string().max(250).optional(),
      fromName: z.string().optional().describe('Defaults to the brand default.'),
      fromEmail: z.string().email().optional().describe('Must be on a verified sending domain. Defaults to the brand default.'),
      include: z.array(audienceRef).min(1).describe('Lists/segments to send to.'),
      exclude: z.array(audienceRef).default([]).describe('Lists/segments to exclude (e.g. recent purchasers, unengaged).'),
      smartSendingHours: z.number().int().min(0).max(168).optional().describe('Skip profiles emailed within this many hours. Omit for the brand default; 0 disables.'),
      holdoutPercent: z.number().min(0).max(50).optional().describe('Percent of the audience held out to measure lift (5-10 recommended).'),
    },
    annotations: DRAFT,
  }, async (a, { api }) => {
    const { include, exclude, ...rest } = a;
    const c = await api.campaigns.create({ ...rest, audience: { include, exclude } });
    return ok(`Created draft campaign ${c.id} "${c.name}" (status ${c.status}). Nothing was sent. Next: campaign_preflight.`, c);
  });

  tool('campaign_preflight', {
    title: 'Campaign preflight',
    description: 'Runs the pre-send checklist for a campaign without sending: audience size, how many are suppressed or not subscribed, estimated sends, blocking problems (e.g. unverified domain, missing postal address/unsubscribe, brand paused) and warnings. Always run and review before request_campaign_send.',
    input: { campaignId: z.string().min(1) },
    annotations: READ,
  }, async (a, { api }) => {
    const r = await api.campaigns.preflight(a.campaignId);
    const lines = [
      `Audience ${r.audienceSize}; suppressed ${r.suppressed}; not subscribed ${r.notSubscribed}; estimated sends ${r.estimatedSends}.`,
      r.blocking.length ? `BLOCKING (must fix before sending):\n${r.blocking.map((b) => `- ${b}`).join('\n')}` : 'No blocking issues.',
      r.warnings.length ? `Warnings:\n${r.warnings.map((w) => `- ${w}`).join('\n')}` : 'No warnings.',
    ];
    return ok(lines.join('\n'), r);
  });

  tool('request_campaign_send', {
    title: 'Request campaign send',
    description: 'Submits a draft campaign for sending (optionally at sendAt). It first re-runs preflight and refuses if anything is blocking. If this API key lacks the campaigns:send scope (the default for agents) the campaign becomes pending_approval and NOTHING is sent until a human approves it in the Relay UI; tell the user that. With campaigns:send it is scheduled and will email real people. Only call when the user explicitly asked to send, after reviewing campaign_preflight with them. Cannot approve, resume or bypass approval.',
    input: {
      campaignId: z.string().min(1),
      sendAt: z.string().datetime({ offset: true }).optional().describe('ISO-8601 time to send; omit for as soon as approved/possible.'),
      confirm: z.literal(true).describe('Must be true: confirms the user asked for this campaign to be sent and reviewed preflight.'),
    },
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true },
  }, async (a, { api }) => {
    const pre = await api.campaigns.preflight(a.campaignId);
    if (pre.blocking.length) {
      return fail(`Not submitted: preflight has blocking issues:\n${pre.blocking.map((b) => `- ${b}`).join('\n')}`, { preflight: pre });
    }
    const c = await api.campaigns.schedule(a.campaignId, a.sendAt ? { sendAt: a.sendAt } : {});
    const msg = c.status === 'pending_approval'
      ? `Campaign ${c.id} is now PENDING APPROVAL. Nothing has been sent. A human with send permission must approve it in the Relay UI (Campaigns → ${c.name}). Estimated sends: ${pre.estimatedSends}.`
      : `Campaign ${c.id} status: ${c.status}${c.sendAt ? ` at ${c.sendAt}` : ''}. Estimated sends: ${pre.estimatedSends}.`;
    return ok(msg, { campaign: c, preflight: { estimatedSends: pre.estimatedSends, warnings: pre.warnings } });
  });

  tool('campaign_report', {
    title: 'Campaign report',
    description: 'Returns a campaign\'s results: sent, skipped by reason, delivered, bounces, complaints, unsubscribes, HUMAN opens/clicks (machine opens and bot clicks reported separately and excluded), revenue, orders, holdout lift, and per-link clicks. Read-only.',
    input: { campaignId: z.string().min(1) },
    annotations: READ,
  }, async (a, { api }) => {
    const r = await api.campaigns.report(a.campaignId);
    const rate = (n: number) => pct(r.sent ? n / r.sent : null);
    const skipped = Object.entries(r.skipped ?? {}).map(([k, v]) => `${k}×${v}`).join(', ');
    const lift = r.lift ? `holdout lift ${pct(r.lift.absoluteLift)} abs (${r.lift.significant ? 'significant' : 'not significant'})` : r.holdout ? 'holdout too small for lift' : 'no holdout';
    return ok([
      `Recipients ${r.recipients}, sent ${r.sent}${skipped ? `, skipped: ${skipped}` : ''}.`,
      `Delivered ${rate(r.delivered)}, hard bounces ${rate(r.hardBounces)}, complaints ${rate(r.complaints)}, unsubscribes ${rate(r.unsubscribes)}.`,
      `Human clicks ${r.humanClicks} (${r.uniqueHumanClickers} unique, ${rate(r.uniqueHumanClickers)}); bot clicks excluded: ${r.botClicks}; human opens ${r.humanOpens}, machine opens excluded: ${r.machineOpens}.`,
      `Revenue ${r.revenue} ${r.currency} from ${r.orders} orders; ${lift}.`,
    ].join('\n'), { ...r, linkClicks: capList(r.linkClicks ?? []).items });
  });

  // ---------------- flows ----------------

  tool('list_flows', {
    title: 'List flows',
    description: 'Lists automation flows with status (draft, live, paused) and version. Read-only.',
    input: { status: z.string().optional(), limit: limit(50), cursor },
    annotations: READ,
  }, async (a, { api }) => pageResult('flow', await api.flows.list(a),
    (f) => `${f.id} "${f.name}" ${f.status}${f.version ? ` v${f.version}` : ''} trigger=${describeTrigger(f.definition)}`,
    ({ definition: _d, ...rest }) => rest));

  tool('get_flow', {
    title: 'Get flow',
    description: 'Returns a flow and its full definition (trigger, nodes, re-entry, exit conditions, holdout). Read-only.',
    input: { flowId: z.string().min(1) },
    annotations: READ,
  }, async (a, { api }) => {
    const f = await api.flows.get(a.flowId);
    return ok(`Flow ${f.id} "${f.name}" ${f.status}: trigger ${describeTrigger(f.definition)}, ${Object.keys(f.definition?.nodes ?? {}).length} nodes, reentry ${f.definition?.reentry?.mode}${f.definition?.reentry?.windowHours ? ` ${f.definition.reentry.windowHours}h` : ''}, holdout ${f.definition?.holdoutPercent ?? 0}%, exitOn ${(f.definition?.exitOn ?? []).map((e) => e.metric).join(', ') || 'none'}.${f.runCounts ? ` Runs: ${f.runCounts.total} total (${f.runCounts.active} active, ${f.runCounts.waiting} waiting, ${f.runCounts.completed} completed, ${f.runCounts.exited} exited, ${f.runCounts.failed} failed).` : ''}`, f);
  });

  tool('validate_flow', {
    title: 'Validate flow definition',
    description: 'Checks a flow definition without saving it: structure, node references, no cycles, delays in range, split percents, re-entry policy, holdout 0-50, embedded segment conditions, plus server-side checks (e.g. templates exist). Returns {valid, errors}. Use repeatedly while drafting.',
    input: { definition: flowDefinition },
    annotations: READ,
  }, async (a, { api }) => {
    try { validateFlow(a.definition); } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      return ok(`Invalid: ${msg}`, { valid: false, errors: [msg] });
    }
    const r = await api.flows.validate(a.definition);
    if (!r.valid) return ok(`Invalid:\n${r.errors.map((x) => `- ${x}`).join('\n')}`, { ...r, advice: [] });
    const advice = flowAdvice(a.definition as unknown as FlowDefinition);
    const warnings = r.warnings ?? [];
    return ok(`Valid.${warnings.length ? `\nWarnings:\n${warnings.map((x) => `- ${x}`).join('\n')}` : ''}${advice.length ? `\nAdvice:\n${advice.map((x) => `- ${x}`).join('\n')}` : ''}`, { ...r, advice });
  });

  tool('create_flow_draft', {
    title: 'Create flow draft',
    description: 'Saves a new flow as a DRAFT from a valid definition. Drafts never run and never send; activation is human-only in the Relay UI. Validate first. Next: simulate_flow against real profiles. Does not modify or activate existing flows.',
    input: { name: z.string().min(1).max(200), definition: flowDefinition },
    annotations: DRAFT,
  }, async (a, { api }) => {
    const def = validateFlow(a.definition);
    const f = await api.flows.create({ name: a.name, definition: def });
    const advice = flowAdvice(def);
    return ok(`Created draft flow ${f.id} "${f.name}" (status ${f.status}). It will not run until a human activates it.${advice.length ? `\nAdvice:\n${advice.map((x) => `- ${x}`).join('\n')}` : ''}`, { flow: f, advice });
  });

  tool('simulate_flow', {
    title: 'Simulate flow',
    description: 'Dry-runs a saved flow for one real profile: whether they would enter (or why not: re-entry, profile filter, holdout), the path through each node, and which emails would be sent or skipped with the preflight reason. Sends nothing, writes nothing. Use after create_flow_draft and before asking a human to activate.',
    input: {
      flowId: z.string().min(1),
      ...profileSel,
      triggerEvent: z.object({
        metric: z.string().optional(),
        properties: z.record(z.string(), z.unknown()).optional(),
      }).optional().describe('Synthetic trigger event for event-triggered flows (e.g. a Started Checkout with cart items).'),
    },
    annotations: READ,
  }, async (a, { api }) => {
    const id = await resolveProfile(api, a);
    if (typeof id !== 'string') return id;
    const r = await api.flows.simulate(a.flowId, { profileId: id, ...(a.triggerEvent ? { triggerEvent: a.triggerEvent } : {}) });
    const lines: string[] = [];
    if (!r.entered) {
      const why = r.steps.find((s) => s.kind === 'reject')?.note;
      lines.push(`Would NOT enter: ${r.rejection ?? 'unknown reason'}${why ? ` (${why})` : ''}.`);
    } else lines.push(`Would enter${r.holdout ? ' (in HOLDOUT: receives nothing by design)' : ''}.`);
    const steps = capList(r.steps ?? []);
    if (steps.items.length) lines.push(`Path: ${steps.items.map(stepLabel).join(' → ')}${steps.truncated ? ` … +${steps.truncated}` : ''}`);
    const sends = (r.steps ?? []).filter((s) => s.kind === 'send');
    if (sends.length) {
      lines.push('Emails (simulated, nothing sent):');
      for (const s of sends) {
        const failed = (s.decision?.checks ?? []).filter((c) => !c.pass).map((c) => `${c.name}${c.detail ? `: ${c.detail}` : ''}`);
        lines.push(`- ${s.nodeId ?? '?'}${s.note ? ` ${s.note}` : ''}: ${s.decision?.outcome ?? 'unknown'}${s.decision?.reason ? ` (${s.decision.reason})` : ''}${failed.length ? ` — ${failed.join('; ')}` : ''}`);
      }
    }
    for (const n of r.notes ?? []) lines.push(`Note: ${n}`);
    return ok(lines.join('\n'), r);
  });

  tool('flow_report', {
    title: 'Flow report',
    description: 'Per-node performance for a flow over N days: sends, skips by reason, human clicks, attributed revenue, plus holdout lift (incrementality). Read-only.',
    input: { flowId: z.string().min(1), days },
    annotations: READ,
  }, async (a, { api }) => {
    const r = await api.flows.report(a.flowId, { days: a.days });
    const nodes = capList(r.nodes ?? []);
    const lines = nodes.items.map((n) => {
      const sk = Object.entries(n.skipped ?? {}).map(([k, v]) => `${k}×${v}`).join(', ');
      return `- ${n.nodeId}${n.label && n.label !== n.nodeId ? ` "${n.label}"` : ''}: reached ${n.reached}, sends ${n.sent}${sk ? `, skipped ${sk}` : ''}${n.deferred ? `, deferred ${n.deferred}` : ''}${n.failed ? `, failed ${n.failed}` : ''}, delivered ${n.delivered}, human clicks ${n.humanClicks} (bot clicks excluded: ${n.botClicks}), revenue ${n.revenue} ${r.currency} from ${n.orders} orders`;
    });
    const t = r.totals;
    const lift = r.lift
      ? `Holdout lift ${pct(r.lift.absoluteLift)} abs (${r.lift.significant ? 'significant' : 'not significant'}).`
      : r.holdout ? `Holdout ${r.holdoutPercent}%: ${r.holdout.n} held out vs ${r.treated.n} treated; too few for lift (needs 100+ in each group).` : 'No holdout configured; lift cannot be measured.';
    return ok([
      `Flow ${a.flowId}, last ${r.days} days: ${r.entered} entered.`,
      `Totals: sends ${t.sent}, human clicks ${t.humanClicks}, revenue ${t.revenue} ${r.currency} from ${t.orders} orders.`,
      ...(lines.length ? lines : ['No email steps.']),
      ...(nodes.truncated ? [`… ${nodes.truncated} more steps omitted.`] : []),
      lift,
    ].join('\n'), { ...r, nodes: nodes.items });
  });

  tool('flow_library', {
    title: 'Flow library',
    description: 'Lists Relay\'s built-in flow templates (welcome series, abandoned cart, browse abandonment, post-purchase, win-back, sunset) with full definitions you can adapt. Start here when building a flow. Read-only.',
    input: {},
    annotations: READ,
  }, async (_a, { api }) => {
    const page = await api.flows.library();
    return pageResult('library flow', { data: page.data ?? [], nextCursor: page.nextCursor ?? null },
      (f) => `${f.id} "${f.name}"${f.description ? `: ${f.description}` : ''}${f.requires?.length ? ` (before activating: ${f.requires.join(' ')})` : ''}`);
  });

  tool('operating_brief', {
    title: 'Marketing operating brief',
    description: 'Summarises evidence across audience, content and sender setup, campaign approvals, flow health, deliverability, commerce data and measurement. Use it first for a broad marketer-facing diagnosis, then investigate source-specific items. Read-only: it never authorizes a send or replaces campaign preflight.',
    input: {},
    annotations: READ,
  }, async (_a, { api }) => {
    const r = await api.operations.brief();
    const lines = r.areas.map((x) => `- ${x.label}: ${x.state} — ${x.detail}`).join('\n');
    return ok(`Marketing operating brief: ${r.state}. ${r.summary}\n${lines}`, r);
  });

  tool('revenue_opportunities', {
    title: 'Revenue opportunities',
    description: 'Ranked, evidence-backed opportunities from the brand’s own data: abandoned checkouts, product views without purchase, new subscribers, first-time buyers, lapsed customers, dormant and unengaged subscribers, and tracking gaps. Money is labelled as value at stake (a fact), a planning scenario (explicit rate and formula, not a forecast) or realized revenue from live flows. Read-only; each open item names the library flow or campaign to draft.',
    input: {},
    annotations: READ,
  }, async (_a, { api }) => {
    const r = await api.opportunities.get();
    if (!r.report) {
      return ok(r.status === 'computing'
        ? 'Opportunities are being computed in the background; try again in a minute.'
        : 'No opportunity snapshot exists yet. A human can press Refresh on the Opportunities page (snapshots are also computed daily).', r);
    }
    const cur = r.report.currency;
    const fmt = (n: number) => `${cur} ${n.toLocaleString('en-US', { maximumFractionDigits: 0 })}`;
    const lines = r.report.opportunities.map((o) => {
      const money = o.realized && o.state === 'covered' ? `realized ${fmt(o.realized.amount)} from ${o.realized.orders} orders in ${o.realized.windowDays} days`
        : o.estimate ? `scenario ${fmt(o.estimate.amount)}/month (${o.estimate.formula})`
          : o.valueAtStake ? `value at stake ${fmt(o.valueAtStake.amount)}` : 'no money estimate';
      const act = o.action?.libraryId ? ` Next: draft library flow "${o.action.libraryId}".` : o.action ? ` Next: ${o.action.label}.` : '';
      const dismissed = o.dismissal ? ` [dismissed: ${o.dismissal.reason}]` : '';
      return `- ${o.title} — ${o.state}${dismissed}; ${money}. ${o.summary}${act}`;
    }).join('\n');
    const head = `Revenue opportunities (${r.report.windowDays}-day window, computed ${r.computedAt}${r.stale ? ', stale' : ''}): ${r.report.totals.open} open, planning total ${fmt(r.report.totals.openEstimate)}/month; ${fmt(r.report.totals.realized)} realized by live flows.`;
    return ok(`${head}\nScenario figures are planning arithmetic, not forecasts.\n${lines}`, r);
  });

  tool('integration_health', {
    title: 'Integration health',
    description: 'Shows whether Shopify data is safe to rely on for reports, attribution and automations. Uses durable connection, historical-sync and successful-reconciliation evidence; a quiet storefront with no recent webhook is not marked unhealthy. Read-only. A human can request an on-demand reconciliation in Relay’s Integrations screen.',
    input: {},
    annotations: READ,
  }, async (_a, { api }) => {
    const result = await api.integrations.list();
    const shopify = result.data.find((i) => i.type === 'shopify');
    if (!shopify) return ok('Shopify is not connected. Shopify order attribution and store-driven automations have no commerce source.', result);
    const health = shopify.health;
    if (!health) return ok(`Shopify ${shopify.shop ?? '(unknown store)'} is ${shopify.status}, but this Relay server did not return health evidence. Ask a human to inspect Integrations.`, shopify);
    const checks = health.checks.map((c) => `- ${c.key.replace(/_/g, ' ')}: ${c.state} — ${c.detail}`).join('\n');
    return ok(`Shopify ${shopify.shop ?? '(unknown store)'}: ${health.state}. ${health.summary}\n${checks}\nLast successful reconciliation: ${shopify.lastReconciliationAt ?? 'none recorded'}.`, shopify);
  });

  // ---------------- deliverability, reports, billing ----------------

  tool('deliverability_status', {
    title: 'Deliverability status',
    description: 'Summarises sending health: send status (active, warming, throttled, paused, under_review) and why, circuit-breaker state with complaint/bounce/block rates, warm-up progress, per-day stats, per-mailbox-provider stats, enforcement actions, and sending-domain authentication status (SPF/DKIM/DMARC). Use to diagnose low delivery or a paused brand. Read-only; cannot resume sending.',
    input: { days },
    annotations: READ,
  }, async (a, { api }) => {
    const [d, domains] = await Promise.all([
      api.deliverability.get({ days: a.days }),
      api.deliverability.domains().catch(() => null),
    ]);
    const r = d.breaker?.rates;
    const lines = [
      `Send status: ${d.sendStatus}${d.sendStatusReason ? ` (${d.sendStatusReason})` : ''}.`,
      `Breaker: ${d.breaker?.state ?? 'unknown'}${d.breaker?.reasons?.length ? ` — ${d.breaker.reasons.join('; ')}` : ''}.`,
      r ? `Breaker rates (rolling ${d.window?.days ?? 7}d, ${d.window?.sent ?? 0} sent): complaints ${pct(r.complaint, 3)} (Gmail target < 0.10%, never ≥ 0.30%; Relay pauses at ${pct(DEFAULT_BREAKER.complaintPause)}), hard bounces ${pct(r.bounce)} (healthy < 2%, Relay pauses at ${pct(DEFAULT_BREAKER.bouncePause, 0)}), policy blocks ${pct(r.block)}.` : '',
      d.warmup ? `Warm-up day ${d.warmup.day}: ${d.warmup.sentToday}/${d.warmup.dailyCap} sent today.` : 'Not warming up.',
      domains ? `Domains: ${domains.data.map((x) => `${x.domain}=${x.status}`).join(', ') || 'none configured'}.` : 'Domains: unavailable.',
      d.enforcement?.length ? `Enforcement actions: ${d.enforcement.slice(0, 5).map((e) => `${e.at} ${e.fromStatus} → ${e.toStatus} by ${e.actor}: ${e.reason}`).join('; ')}.` : 'No enforcement actions.',
    ].filter(Boolean);
    return ok(lines.join('\n'), { ...d, daily: (d.daily ?? []).slice(-31), domains: domains?.data ?? null });
  });

  tool('attribution_report', {
    title: 'Attribution report',
    description: 'Compares email-attributed revenue under several models side by side (human click 1d/3d/5d, click-or-human-open 5d, raw-open 5d "industry default") against Shopify order truth, so you can see how much revenue claims depend on the model. Read-only.',
    input: { days },
    annotations: READ,
  }, async (a, { api }) => {
    const r = await api.reports.attribution({ days: a.days });
    const models = (r.models ?? []).map((m) => `- ${m.label}: revenue ${m.revenue} ${r.currency}, orders ${m.orders}${m.isDefault ? ' [brand model]' : ''}${m.isIndustryDefault ? ' [counts machine opens/bot clicks]' : ''}`).join('\n');
    const truth = r.shopifyTruth ? `Shopify total: revenue ${r.shopifyTruth.revenue} ${r.currency}, orders ${r.shopifyTruth.orders}.` : 'No Shopify orders recorded.';
    const notes = (r.notes ?? []).map((n) => `Note: ${n}`).join('\n');
    return ok(`Attribution, last ${r.days} days (${r.ordersConsidered} profile-linked orders considered):\n${models || '(no models returned)'}\n${truth}${notes ? `\n${notes}` : ''}\nPrefer the human-click models; open-based numbers are inflated by Apple MPP.`, r);
  });

  tool('billing_usage', {
    title: 'Billing usage',
    description: 'Returns this month\'s billable usage (unique profiles actually messaged; stored, suppressed and unsubscribed profiles are not billed) and the month-end forecast with its method. Read-only.',
    input: {},
    annotations: READ,
  }, async (_a, { api }) => {
    const u = await api.billing.usage();
    const f = u.forecast;
    return ok(`Period ${u.period}: ${u.messagedProfiles} messaged profiles so far (tier ${f.currentTier.name}). Month-end forecast ${f.projected} (${f.projectedTier.name})${f.willChangeTier ? ', WILL change tier' : ''}; method: ${f.method}.`, u);
  });

  // ---------------- events ----------------

  tool('track_event', {
    title: 'Track event',
    description: `Records a real customer event (e.g. "${METRICS.viewedProduct}", "${METRICS.startedCheckout}", or a custom metric) on a profile, creating the profile if needed. WARNING: events can trigger LIVE flows that email the person. Use only for real integrations or when the user explicitly asks; for testing flows use simulate_flow instead. Cannot change consent. Pass idempotencyKey to make retries safe.`,
    input: {
      email: z.string().email().optional(),
      externalId: z.string().optional(),
      profileId: z.string().optional(),
      metric: z.string().min(1).max(200).describe('Metric name (case-sensitive).'),
      properties: z.record(z.string(), z.unknown()).optional(),
      value: z.number().optional().describe('Monetary value, if any.'),
      occurredAt: z.string().datetime({ offset: true }).optional(),
      idempotencyKey: z.string().max(200).optional(),
    },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
  }, async (a, { api }) => {
    if (!a.email && !a.externalId && !a.profileId) return fail('Provide email, externalId or profileId.');
    const r = await api.events.track({
      profile: { ...(a.email ? { email: a.email } : {}), ...(a.externalId ? { externalId: a.externalId } : {}), ...(a.profileId ? { id: a.profileId } : {}) },
      metric: a.metric, properties: a.properties, value: a.value, occurredAt: a.occurredAt, idempotencyKey: a.idempotencyKey,
    });
    return ok(r.duplicate ? `Duplicate: event already recorded as ${r.eventId}.` : `Recorded event ${r.eventId} for profile ${r.profileId}.`, r);
  });

  // ---------------- resources ----------------

  server.registerResource('segment-dsl', 'relay://docs/segment-dsl', {
    title: 'Segment definition language',
    description: 'Grammar, fields, operators and validated examples for Relay segment definitions (also used by flow conditions).',
    mimeType: 'text/markdown',
  }, async (uri) => ({ contents: [{ uri: uri.href, mimeType: 'text/markdown', text: segmentDslMarkdown() }] }));

  server.registerResource('flow-dsl', 'relay://docs/flow-dsl', {
    title: 'Flow definition language',
    description: 'Grammar, node types, validation rules, recommended defaults and validated examples for Relay flow definitions.',
    mimeType: 'text/markdown',
  }, async (uri) => ({ contents: [{ uri: uri.href, mimeType: 'text/markdown', text: flowDslMarkdown() }] }));

  // ---------------- prompts ----------------

  server.registerPrompt('diagnose_deliverability', {
    title: 'Diagnose deliverability',
    description: 'Step-by-step deliverability investigation for this brand using Relay evidence.',
    argsSchema: {
      days: z.string().optional().describe('Look-back window in days (default 30).'),
      email: z.string().optional().describe('A recipient who reports not receiving mail (optional).'),
    },
  }, (args) => ({
    messages: [{
      role: 'user',
      content: {
        type: 'text',
        text: `Diagnose this brand's email deliverability over the last ${args.days || '30'} days.
1. Call deliverability_status. Report send status, breaker state and every rate against thresholds: complaint (spam) rate below 0.1% is healthy, 0.1-0.3% is a warning, 0.3%+ is Gmail's hard limit; hard bounces above 2% need list hygiene, 5%+ is critical.
2. Check sending domains: SPF, DKIM (aligned to the From domain) and DMARC must all pass; bulk senders to Gmail/Yahoo/Microsoft are rejected without them.
3. If warming up, check that daily volume respects the cap and that the most engaged recipients are mailed first.
4. ${args.email ? `Call explain_profile for ${args.email} and report every skip/defer reason and check.` : 'If the user mentions a specific recipient, call explain_profile for them.'}
5. Look at recent campaign_report results for complaint or bounce spikes and which audience caused them.
6. Recommend concrete fixes ranked by impact (e.g. sunset unengaged profiles, confirm opt-in on imports, fix DNS records, add smart sending). Never recommend buying lists, rotating domains/IPs to escape reputation, or tricks to evade spam filters.
Do not change anything; this is an investigation.`,
      },
    }],
  }));

  server.registerPrompt('build_abandoned_cart_flow', {
    title: 'Build abandoned cart flow',
    description: 'Drafts, validates and simulates an abandoned-cart/checkout flow; ends with a draft for a human to activate.',
    argsSchema: {
      trigger: z.string().optional().describe(`Trigger metric (default "${METRICS.startedCheckout}"; or "${METRICS.addedToCart}").`),
      emails: z.string().optional().describe('Number of reminder emails (1-3, default 2).'),
      testProfileEmail: z.string().optional().describe('A real profile email to simulate against.'),
    },
  }, (args) => ({
    messages: [{
      role: 'user',
      content: {
        type: 'text',
        text: `Build an abandoned-cart flow for this brand.
- Read relay://docs/flow-dsl first, and call flow_library to start from the built-in abandoned-cart template.
- Trigger: event "${args.trigger || METRICS.startedCheckout}". ${args.emails || '2'} reminder email(s); first after ~1-4 hours, later ones 1 day apart.
- exitOn MUST include "${METRICS.placedOrder}" so buyers stop receiving reminders.
- reentry: { "mode": "window", "windowHours": 168 }. holdoutPercent: 10. profileFilter: email_consent = subscribed.
- Use smartSendingHours 0 only on the first reminder (time-critical); keep the brand default on later ones.
- Use list_templates/get_template to pick templates (or create_template with {{ unsubscribe_url }} and the brand postal address). Subjects must be honest; no fake urgency.
- validate_flow until valid, then create_flow_draft, then simulate_flow${args.testProfileEmail ? ` for ${args.testProfileEmail}` : ' for a couple of real profiles'} with a synthetic trigger event.
- Report the draft flow id, the simulated path, and remind the user that a human must review and activate it in the Relay UI.`,
      },
    }],
  }));

  return server;
}

function stepLabel(s: FlowTraceStep): string {
  return `${s.nodeId ?? '∅'}:${s.kind}${s.note ? `(${s.note})` : ''}`;
}

function describeTrigger(d: FlowDefinition | undefined): string {
  const t = d?.trigger;
  if (!t) return 'unknown';
  switch (t.type) {
    case 'event': return `event "${t.metric}"`;
    case 'segment_entered': return `segment_entered ${t.segmentId}`;
    case 'list_joined': return `list_joined ${t.listId}`;
    case 'api': return 'api';
  }
}

/** Non-blocking best-practice advice for a valid flow definition. */
export function flowAdvice(d: FlowDefinition): string[] {
  const out: string[] = [];
  const sends = Object.values(d.nodes).filter((n) => n.type === 'send_email');
  const cartLike = d.trigger.type === 'event' &&
    ([METRICS.startedCheckout, METRICS.addedToCart, METRICS.viewedProduct] as string[]).includes(d.trigger.metric);
  if (cartLike && !(d.exitOn ?? []).some((e) => e.metric === METRICS.placedOrder)) {
    out.push(`Add exitOn [{ "metric": "${METRICS.placedOrder}" }] so buyers stop receiving reminders.`);
  }
  if (d.reentry.mode === 'always') out.push('reentry "always" can email the same person on every trigger; prefer "window" (e.g. 168h) or "once".');
  if (sends.length && !(d.holdoutPercent && d.holdoutPercent > 0)) out.push('Consider holdoutPercent 5-10 to measure real lift.');
  if (sends.length > 1 && sends.every((n) => n.type === 'send_email' && n.smartSendingHours === 0)) {
    out.push('Every email disables smart sending (smartSendingHours 0); keep the brand default on non-urgent emails.');
  }
  if (sends.length && !d.profileFilter) out.push('Add a profileFilter requiring email_consent = subscribed for marketing flows.');
  return out;
}

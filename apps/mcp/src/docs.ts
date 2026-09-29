/**
 * Markdown references for the segment and flow definition languages, generated from the
 * constants and types in @relay/core so they cannot drift from what the API validates.
 * Every example here is validated by the test suite with validateSegment/validateFlow.
 */
import {
  DEFAULT_BREAKER, MAX_NODES, METRICS, PROFILE_FIELDS,
  type FieldOp, type FlowDefinition, type FlowNode, type SegmentGroup,
} from '@relay/core';

const OPS = [
  ['eq', 'scalar', 'Equal (case-insensitive for strings).'],
  ['neq', 'scalar', 'Not equal; also true when the field is missing.'],
  ['contains', 'string', 'Substring match, case-insensitive.'],
  ['not_contains', 'string', 'No substring match; true when missing.'],
  ['starts_with', 'string', 'Prefix match, case-insensitive.'],
  ['gt', 'number | ISO date', 'Greater than (numbers numerically, ISO dates by time).'],
  ['gte', 'number | ISO date', 'Greater than or equal.'],
  ['lt', 'number | ISO date', 'Less than.'],
  ['lte', 'number | ISO date', 'Less than or equal.'],
  ['exists', '(none)', 'Field present and not empty.'],
  ['not_exists', '(none)', 'Field missing or empty.'],
  ['in', 'array of scalars', 'Value is one of the array items.'],
  ['not_in', 'array of scalars', 'Value is none of the array items; true when missing.'],
  ['within_last_days', 'number (days)', 'Date field is within the last N days.'],
  ['more_than_days_ago', 'number (days)', 'Date field is older than N days.'],
] as const satisfies readonly (readonly [FieldOp, string, string])[];

// Compile-time check that the table above lists every FieldOp.
type MissingOps = Exclude<FieldOp, (typeof OPS)[number][0]>;
const _allOpsListed: MissingOps extends never ? true : never = true;
void _allOpsListed;

const NODE_TYPES = [
  ['delay', '`{ type, duration: {amount, unit}, next }`', 'Wait a fixed time (1 minute to 365 days). unit: minutes | hours | days.'],
  ['wait_for_event', '`{ type, metric, where?, timeout, onEvent, onTimeout }`', 'Wait until the profile does something, or time out.'],
  ['condition', '`{ type, condition: SegmentGroup, yes, no }`', 'Branch on a segment-DSL condition evaluated at that moment.'],
  ['split', '`{ type, branches: [{percent, next}, ...] }`', 'Random A/B split; 2+ branches; percents sum to exactly 100. Deterministic per run.'],
  ['send_email', '`{ type, templateId, subject, preheader?, smartSendingHours?, next }`', 'Send a template. Passes every preflight check (consent, suppression, smart sending, quiet hours...) or is skipped with a recorded reason.'],
  ['update_profile', '`{ type, set: {key: scalar}, next }`', 'Set profile properties (non-empty `set`).'],
  ['exit', '`{ type }`', 'End the run.'],
] as const satisfies readonly (readonly [FlowNode['type'], string, string])[];
type MissingNodes = Exclude<FlowNode['type'], (typeof NODE_TYPES)[number][0]>;
const _allNodesListed: MissingNodes extends never ? true : never = true;
void _allNodesListed;

export const SEGMENT_EXAMPLES: { title: string; definition: SegmentGroup }[] = [
  {
    title: 'Engaged subscribers: subscribed, clicked (human) in the last 90 days',
    definition: {
      all: [
        { type: 'profile', field: 'email_consent', op: 'eq', value: 'subscribed' },
        { type: 'event', metric: METRICS.clickedEmail, op: 'at_least', count: 1, withinDays: 90 },
      ],
    },
  },
  {
    title: 'Repeat buyers in the US or Canada who have not ordered in 60 days (win-back)',
    definition: {
      all: [
        { type: 'event', metric: METRICS.placedOrder, op: 'at_least', count: 2 },
        { type: 'event', metric: METRICS.placedOrder, op: 'none', withinDays: 60 },
        { type: 'profile', field: 'country', op: 'in', value: ['US', 'CA'] },
      ],
    },
  },
  {
    title: 'VIPs by custom property, excluding a list',
    definition: {
      all: [
        { any: [
          { type: 'profile', field: 'properties.lifetime_value', op: 'gte', value: 500 },
          { type: 'profile', field: 'properties.tier', op: 'eq', value: 'gold' },
        ] },
        // Placeholder: use the real list's uuid.
        { type: 'list', id: '00000000-0000-4000-8000-000000000000', in: false },
      ],
    },
  },
  {
    title: 'Viewed a specific product category but did not order in 7 days',
    definition: {
      all: [
        { type: 'event', metric: METRICS.viewedProduct, op: 'at_least', count: 1, withinDays: 7,
          where: [{ key: 'category', op: 'eq', value: 'Shoes' }] },
        { not: { type: 'event', metric: METRICS.placedOrder, op: 'at_least', count: 1, withinDays: 7 } },
      ],
    },
  },
];

export const FLOW_EXAMPLES: { title: string; name: string; definition: FlowDefinition }[] = [
  {
    title: 'Abandoned checkout: 2 emails, ends on purchase, 10% holdout',
    name: 'Abandoned checkout',
    definition: {
      trigger: { type: 'event', metric: METRICS.startedCheckout },
      entry: 'wait1',
      reentry: { mode: 'window', windowHours: 168 },
      holdoutPercent: 10,
      exitOn: [{ metric: METRICS.placedOrder }],
      profileFilter: { all: [{ type: 'profile', field: 'email_consent', op: 'eq', value: 'subscribed' }] },
      nodes: {
        wait1: { type: 'delay', duration: { amount: 4, unit: 'hours' }, next: 'email1' },
        email1: { type: 'send_email', templateId: 'TEMPLATE_ID_1', subject: 'You left something behind', smartSendingHours: 0, next: 'wait2' },
        wait2: { type: 'delay', duration: { amount: 1, unit: 'days' }, next: 'clicked' },
        clicked: {
          type: 'condition',
          condition: { all: [{ type: 'event', metric: METRICS.clickedEmail, op: 'at_least', count: 1, withinDays: 1 }] },
          yes: null,
          no: 'email2',
        },
        email2: { type: 'send_email', templateId: 'TEMPLATE_ID_2', subject: 'Still thinking it over?', next: null },
      },
    },
  },
  {
    title: 'Welcome series with an A/B split on the second email',
    name: 'Welcome series',
    definition: {
      trigger: { type: 'list_joined', listId: 'NEWSLETTER_LIST_ID' },
      entry: 'welcome',
      reentry: { mode: 'once' },
      nodes: {
        welcome: { type: 'send_email', templateId: 'TEMPLATE_WELCOME', subject: 'Welcome to the club', smartSendingHours: 0, next: 'wait' },
        wait: { type: 'delay', duration: { amount: 2, unit: 'days' }, next: 'ab' },
        ab: { type: 'split', branches: [{ percent: 50, next: 'storyA' }, { percent: 50, next: 'storyB' }] },
        storyA: { type: 'send_email', templateId: 'TEMPLATE_STORY_A', subject: 'Why we started', next: 'tag' },
        storyB: { type: 'send_email', templateId: 'TEMPLATE_STORY_B', subject: 'Our bestsellers', next: 'tag' },
        tag: { type: 'update_profile', set: { welcome_completed: true }, next: null },
      },
    },
  },
];

const code = (v: unknown) => '```json\n' + JSON.stringify(v, null, 2) + '\n```';

export function segmentDslMarkdown(): string {
  return `# Relay segment definition language

A segment definition is a JSON boolean tree (TypeScript type \`SegmentGroup\` in \`@relay/core\`).
The same definition is used for segments, flow \`profileFilter\`s and flow \`condition\` nodes.

## Structure

- The **root must be a group**: \`{ "all": [...] }\` (AND), \`{ "any": [...] }\` (OR) or \`{ "not": node }\`.
- Groups nest. Max depth **6**, max **50** conditions in total. Groups must not be empty.
- A leaf is one of three condition types:

### 1. Profile condition
\`{ "type": "profile", "field": <field>, "op": <op>, "value"?: ... }\`

Built-in fields: ${PROFILE_FIELDS.map((f) => `\`${f}\``).join(', ')}.
Any other attribute must be written \`properties.<key>\` (e.g. \`properties.lifetime_value\`). Unknown built-in names are rejected.
\`email_consent\` is one of \`subscribed\`, \`unsubscribed\`, \`never_subscribed\`.

### 2. Event condition
\`{ "type": "event", "metric": <name>, "op": "at_least" | "at_most" | "exactly" | "none", "count"?: int, "withinDays"?: 1-3650, "where"?: PropertyFilter[], "humanOnly"?: boolean }\`

- \`count\` (integer ≥ 0) is required for every op except \`none\` (zero occurrences).
- \`withinDays\` omitted = all time. Using it makes the segment *time-relative* (re-evaluated periodically).
- \`where\` filters event properties: \`{ "key": "category", "op": "eq", "value": "Shoes" }\` (same operators as below).
- \`humanOnly\` defaults to **true**: machine opens (Apple Mail Privacy Protection) and bot/scanner clicks are excluded. Leave it true; raw opens are not engagement.

Canonical metric names: ${Object.values(METRICS).map((m) => `\`${m}\``).join(', ')}. Custom metrics sent via the events API are also allowed (exact, case-sensitive name).

### 3. Membership condition
\`{ "type": "list" | "segment", "id": "<uuid>", "in": true | false }\`

The id must be the uuid of an existing list/segment in this brand; anything else is rejected.

## Operators (profile fields and event \`where\` filters)

| op | value | meaning |
|---|---|---|
${OPS.map(([op, v, m]) => `| \`${op}\` | ${v} | ${m} |`).join('\n')}

### Value rules
- Missing = absent, \`null\` or \`""\`. Objects/arrays count for \`exists\` but never compare (treated as missing by every other operator).
- Text comparisons trim spaces and ignore case. A JSON number compared with \`eq\`/\`in\` against a numeric value compares numerically.
- Numbers: \`12\`, \`-1.5\`, \`1e3\` (numbers or numeric strings). \`NaN\`, \`Infinity\`, \`0x10\`, \`1_000\` are not numbers.
- Dates: ISO-8601 only — \`2026-01-15\`, \`2026-01-15T10:00:00Z\`, \`2026-01-15T10:00:00+05:30\`. No offset means UTC. Words like "yesterday"/"now" and US formats are not dates. For relative dates use \`within_last_days\` / \`more_than_days_ago\`.
- A comparison whose value or target does not parse simply does not match.

## Examples

${SEGMENT_EXAMPLES.map((e) => `### ${e.title}\n${code(e.definition)}`).join('\n\n')}

## Workflow for agents

1. Draft the definition.
2. Call \`preview_segment\` to see the count and a sample (no side effects).
3. Only then \`create_segment\`. Creating a segment never sends email.
`;
}

export function flowDslMarkdown(): string {
  return `# Relay flow definition language

A flow (automation) is a JSON DAG (TypeScript type \`FlowDefinition\` in \`@relay/core\`):

\`\`\`ts
{
  trigger: { type: 'event', metric, where? } | { type: 'segment_entered', segmentId } | { type: 'list_joined', listId } | { type: 'api' },
  entry: string | null,          // id of the first node
  nodes: Record<string, FlowNode>,
  reentry: { mode: 'once' | 'window' | 'always', windowHours? },   // required
  profileFilter?: SegmentGroup,  // must match to enter; re-checked before every send
  exitOn?: { metric, where? }[], // any of these events ends active runs immediately
  holdoutPercent?: number,       // 0-50; entrants held out receive nothing (for measuring lift)
}
\`\`\`

## Rules the validator enforces

- Node ids match \`[A-Za-z0-9_-]{1,64}\`; at most **${MAX_NODES}** nodes.
- Every \`next\`/\`yes\`/\`no\`/\`onEvent\`/\`onTimeout\`/branch target is an existing node id or \`null\` (= end of run).
- **No cycles** (a cycle could email one person without bound).
- \`reentry.mode = 'window'\` needs \`windowHours > 0\`. \`holdoutPercent\` must be 0-50.
- Conditions and \`profileFilter\` use the segment DSL (see \`relay://docs/segment-dsl\`).

## Node types

| type | shape | what it does |
|---|---|---|
${NODE_TYPES.map(([t, s, d]) => `| \`${t}\` | ${s} | ${d} |`).join('\n')}

\`smartSendingHours\` on \`send_email\`: skip if the profile received any marketing email in that many hours. Omit to use the brand default; set \`0\` only for time-critical messages such as the first abandoned-cart or welcome email.

\`topicId\` on \`send_email\` is an optional active subscription-topic id for that brand. Omit it to use the brand’s default marketing topic. Relay checks the recipient’s latest topic choice immediately before every marketing send; global unsubscribe and suppression still win.

## Recommended defaults

- **Re-entry:** abandoned cart/checkout/browse: \`{ "mode": "window", "windowHours": 168 }\` (once a week); welcome: \`{ "mode": "once" }\`; post-purchase: window 24-72h. Avoid \`always\`.
- **exitOn:** cart, checkout and browse abandonment flows must include \`{ "metric": "${METRICS.placedOrder}" }\` so buyers stop getting reminders.
- **Holdout:** 5-10% for revenue flows so lift can be measured honestly.
- **profileFilter:** require \`email_consent = subscribed\` for marketing flows.
- **Durations:** \`{ "amount": 4, "unit": "hours" }\`; units are \`minutes\`, \`hours\`, \`days\`.

## Circuit-breaker context

The platform pauses a brand automatically at complaint rate ≥ ${(DEFAULT_BREAKER.complaintPause * 100).toFixed(2)}% or hard-bounce rate ≥ ${(DEFAULT_BREAKER.bouncePause * 100).toFixed(0)}%. Aggressive flows (short delays, no smart sending, \`always\` re-entry) are the usual cause.

## Examples

${FLOW_EXAMPLES.map((e) => `### ${e.title}\n${code(e.definition)}`).join('\n\n')}

## Workflow for agents

1. Draft the definition (start from \`flow_library\` when possible).
2. \`validate_flow\` until valid.
3. \`create_flow_draft\` (always created as a draft; never goes live).
4. \`simulate_flow\` against a few real profile ids (dry run, no sends) and read the trace.
5. Hand over to a human to review and activate in the Relay UI. Agents cannot activate flows.
`;
}

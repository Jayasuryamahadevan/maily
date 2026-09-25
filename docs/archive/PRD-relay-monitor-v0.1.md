# Relay — Product Requirements Document

**Status:** Validation-first specification  
**Owner:** Product  
**Version:** 0.1  
**Last updated:** 2026-09-25

## 1. Decision and product boundary

Relay is a read-only, multi-account operational assurance product for agencies that manage Shopify/Klaviyo lifecycle programs. It is **not** an email sender, an ESP replacement, an inbox-placement guarantee, or a generic AI audit tool.

The first product decision is deliberately gated:

> We will not build an MVP until paid design partners demonstrate that portfolio-level monitoring finds recurring, costly incidents that Klaviyo's native tools and their current process do not adequately prevent.

This is necessary because Klaviyo already provides flow testing, skip reasons, flow history, profile message history, flow analytics, metric anomaly monitoring, and AI-assisted audits. A single-account debugger that repeats those features is not a viable wedge.

## 2. Customer and problem

### Primary customer

The initial buyer is an owner or operations/lifecycle lead at an ecommerce retention agency that:

- manages **10–75** Shopify brands using Klaviyo;
- has at least two people changing flows, campaigns, integrations, or account configuration;
- performs recurring account reviews manually; and
- can approve a $300–$1,000/month operational software purchase without enterprise procurement.

The day-to-day user is the agency's lifecycle strategist or technical implementation lead. Their client is a secondary stakeholder, not the initial buyer.

### Problem statement

An agency can miss a revenue-impacting change or data failure across its client portfolio because account checks are manual, evidence is fragmented, and no portfolio-level view prioritizes which account needs attention. The agency learns about an issue after a report, a client question, or a revenue decline.

This is a real problem only when all of the following are true for a customer:

1. It happened at least twice in the last 90 days.
2. The issue required manual investigation across more than one view/tool.
3. The agency can name the time, client-risk, or recoverable revenue cost.
4. A current native feature or existing tool did not surface it soon enough.

If any condition is absent, Relay is not justified for that customer.

### Evidence and limits

There is evidence that agencies sell audits and ongoing lifecycle management, which establishes spend on the broad outcome. It does **not** establish demand for a new SaaS product. Native Klaviyo capabilities cover much of the individual-account workflow. The only hypothesis worth testing is the cross-account operational workflow.

See [Research notes](#13-research-notes) for source links and limitations.

## 3. Jobs to be done

### Job A — prevent a missed client issue

When I manage many client accounts, I need a short, evidence-backed list of new account risks so I can investigate the right client before a weekly report or client escalation.

**Success:** a user can move from an alert to source evidence in under five minutes, without asking an engineer to assemble data.

### Job B — prove what changed

When a client asks why a lifecycle outcome changed, I need a dated explanation of the relevant account, flow, metric, and configuration change so I can take a defensible action.

**Success:** Relay distinguishes `observed`, `inferred`, and `unknown`; it never claims causality that its data cannot prove.

### Job C — run a reliable account-review process

When I prepare a client review, I need a consistent evidence pack across accounts so the agency does not rely on memory, screenshots, or a different analyst's judgment.

**Success:** a review record identifies what was checked, which data was unavailable, what was resolved, and who acknowledged it.

## 4. Validation gate (G0)

This is the first deliverable. It precedes software development.

### Method

Interview 15 qualified agencies. Do not present feature ideas until they have shown their existing workflow. Ask for the most recent incident and, with permission, inspect its timeline or anonymized evidence.

Required questions:

1. Show the last flow, event, deliverability, or configuration issue discovered after it affected a client.
2. How was it discovered? Which people and tools were involved?
3. How long did investigation take? What was the client or business impact?
4. What current native features, audit tools, or agency process were used? Why were they insufficient?
5. How often does the same class of issue occur across the portfolio?
6. Would you pay for a 30-day read-only pilot that finds this class of issue? What account count and price are acceptable?

### Pass criteria

Proceed only if all criteria are met:

- At least **8 of 15** agencies have a qualifying incident in the past 90 days.
- At least **5 of 15** independently describe the same high-frequency incident class.
- At least **3** agree to a paid pilot or provide a written budget-backed design-partner commitment.
- At least **2** show that Klaviyo native capabilities and an existing audit tool did not provide timely, sufficient evidence for that incident class.

### Kill or pivot criteria

Stop this direction if agencies primarily want one-off audits, if their current process already resolves incidents fast enough, or if they will only use a free tool. Pivot only toward a problem with documented repeated incidents and paid commitment.

## 5. MVP scope after G0 passes

The MVP supports Klaviyo only and operates with read-only OAuth access. Shopify is optional and introduced only when the validated incident class requires an independent event source.

### Included

1. **Agency portfolio**
   - Agency workspace, client-account connections, roles, and account ownership.
   - A portfolio screen ranked by active, evidence-backed issues.

2. **Scheduled snapshots**
   - Retrieve permitted Klaviyo metadata, flow state/history, message/flow analytics, metrics, and account configuration on an explicit schedule.
   - Store raw snapshots, normalized records, retrieval timestamp, source timestamp, and schema version.
   - Show `unknown` rather than an assumed healthy state when a source is unavailable or data is insufficient.

3. **Deterministic health rules**
   - Rules are versioned, explainable, and produce evidence links.
   - Initial rules are selected only from G0 incidents. Candidate examples are a paused/deleted critical flow, material metric-volume drop, sudden flow entry/send drop, and a configuration change followed by a material outcome change.
   - A rule may flag correlation. It must not state that a configuration change caused a revenue loss unless validated causal evidence exists.

4. **Investigation record**
   - Issue state: new, acknowledged, investigating, resolved, dismissed.
   - Evidence snapshot, rule version, owner, comments, resolution reason, and immutable audit history.
   - Deep links back to the relevant Klaviyo object wherever possible.

5. **Notifications and review digest**
   - Email and Slack notifications for newly opened high-severity issues.
   - A weekly digest for each account owner.
   - Alert grouping, cooldowns, and reopen rules to avoid alert fatigue.

6. **Read-only export**
   - CSV/PDF review report showing status, evidence, data freshness, and unresolved issues.
   - No white-labeling in the first release unless paid design partners require it.

### Explicitly excluded

- Sending email/SMS/push, changing flows, or modifying customer data.
- Rebuilding Klaviyo's profile inbox, skip-reason UI, flow editor, flow testing, history, or Composer audit.
- Inbox-placement claims without independently collected seed-test evidence.
- Revenue prediction, AI-generated recommendations, or a universal health score.
- Support for Mailchimp, Braze, Salesforce, or custom ESPs.
- Automatic remediation, auto-pausing, auto-publishing, or data writes.

These exclusions are product safety controls, not merely deferred features.

## 6. User stories and acceptance criteria

| ID | User story | Acceptance criteria |
|---|---|---|
| P1 | As an agency admin, I connect a client account without exposing a shared API key. | OAuth state/PKCE validation succeeds; scopes are least-privilege read-only; token is encrypted; connection owner and time are recorded. |
| P2 | As an operator, I see which client deserves attention first. | Portfolio page loads the current issues, severity, freshness, and owner; every issue has at least one evidence item or is marked `data unavailable`. |
| P3 | As an operator, I inspect an alert before contacting a client. | An issue shows rule version, observed values, baseline definition, relevant object IDs, retrieval times, and a source deep link; no hidden AI reasoning is required. |
| P4 | As an operator, I prevent repeated work. | I can acknowledge, assign, resolve, or dismiss an issue; the action is retained in an append-only audit trail. |
| P5 | As an agency lead, I know whether monitoring is working. | Connection health, last successful sync, next scheduled sync, rate-limit delay, and failed-job status are visible per account. |
| P6 | As a client-facing lead, I export a review. | The report states its period, data freshness, source limitations, issues, disposition, and does not imply that delivery equals inbox placement. |

## 7. Product rules

1. **Evidence before assertion.** Every visible finding includes source, observation time, rule version, and confidence state.
2. **No invisible scoring.** A score is allowed only if its weighting is displayed and validated with design partners. The MVP should prefer prioritized issues over a single score.
3. **No write access.** Read-only scopes are a permanent MVP constraint.
4. **No false delivery claim.** SMTP/ESP acceptance is not inbox placement. Relay must label it accurately.
5. **No alert without an action.** Each alert names the exact object, observed change, expected/baseline value, and next inspection step.
6. **Unknown is valid.** Missing permissions, insufficient history, stale data, or source errors suppress conclusions.

## 8. Metrics

### Validation metrics (G0)

- Qualified interviews completed
- Qualifying incidents evidenced
- Repeated incident class frequency
- Paid pilots committed and collected

### Product metrics (only after paid pilots)

- Median time from source observation to Relay alert
- Median time from alert to acknowledged investigation
- Percentage of high-severity alerts judged actionable by pilot users
- False-positive rate, measured by dismissed alerts with no action
- Weekly active agency operators
- Accounts reviewed without manual spreadsheet export
- Pilot renewal rate

### Guardrails

- At least 80% of high-severity alerts must be judged actionable in a monthly review.
- No more than one high-severity alert per account per day unless independently evidenced.
- 100% of alerts display data freshness and source evidence.
- Zero data-write API calls from Relay production credentials.

## 9. Pricing hypothesis (not a commitment)

Do not publish pricing until G0. For interviews, test willingness using a paid, 30-day concierge pilot priced per connected client account. The price must be compared with the agency's demonstrated review cost and client-risk, not competitor prices alone.

The product must not be priced as a promise of recovered revenue. It sells earlier detection and evidence-backed operational review.

## 10. Rollout plan

| Stage | Entry condition | Deliverable | Exit condition |
|---|---|---|---|
| G0: Discovery | None | Interview evidence and paid commitments | All pass criteria in section 4 |
| G1: Technical spike | G0 passes | One read-only sandbox integration, API capability matrix, data-retention review | Connector can snapshot required data reliably and legally |
| G2: Concierge pilot | G1 passes | Human-reviewed weekly portfolio report for 3 agencies | Alert precision/utility meets guardrails |
| G3: MVP | G2 passes | Self-serve portfolio, issues, evidence, notifications | Pilots renew without founder-led report assembly |
| G4: Scale | G3 passes | Multi-region readiness, billing, support playbooks | Operational and security readiness sign-off |

## 11. Risks and mitigations

| Risk | Mitigation |
|---|---|
| Klaviyo adds the validated capability natively | Do not build until a gap survives G0; stay read-only and integrate where native data ends. |
| Existing audit tools already satisfy agencies | Ask users to show their tools during discovery and reject overlap without a documented failure. |
| OAuth/API lacks data needed for a reliable rule | Maintain a capability matrix; no rule ships without sufficient source data and tests. |
| Alert fatigue destroys trust | Start with few high-confidence rules, cooldowns, triage states, and monthly precision review. |
| Sensitive customer data is over-collected | Collect metadata first; prohibit email-body ingestion; encrypt tokens and minimize retention. |
| “Revenue loss” is falsely attributed | Display correlations and evidence; use causal language only for directly verified cases. |

## 12. Open decisions

1. Which exact incident class passes G0 and becomes the first rule?
2. Does the validated issue need Shopify as an independent source, or is Klaviyo-only evidence sufficient?
3. What API permissions and rate limits are available for the needed data?
4. Is the buyer an agency owner, operations leader, or technical lifecycle lead?
5. What data-retention period is acceptable to the paid pilots?

## 13. Research notes

- Klaviyo documents native flow testing, including trigger preview and manual review: [How to test and preview flow messages](https://help.klaviyo.com/hc/en-us/articles/115002774972).
- Klaviyo documents flow-level skip reasons and profile message history: [Troubleshooting skipped flow messages](https://help.klaviyo.com/hc/en-us/articles/1260805003210) and [Understanding profiles](https://help.klaviyo.com/hc/en-us/articles/115005247088).
- Klaviyo documents flow history, analytics, metric monitoring, and Composer audits: [Flow history](https://help.klaviyo.com/hc/en-us/articles/4402385748635), [Metric monitoring](https://help.klaviyo.com/hc/en-us/articles/13913401149595), and [Composer audits](https://help.klaviyo.com/hc/en-us/articles/52308768764443).
- Existing products demonstrate competitive overlap but not verified market size: [FlowScore](https://www.klaviyoscore.com/pricing) and [FlowAudit](https://www.flowaudit.io/).
- Agency price pages demonstrate spend on services, not SaaS willingness: [Netalico pricing example](https://netalico.com/blogs/netalico-digest/how-much-does-a-klaviyo-agency-cost).

These sources establish that the broad problem exists and is already served. They do not substitute for G0 customer evidence.

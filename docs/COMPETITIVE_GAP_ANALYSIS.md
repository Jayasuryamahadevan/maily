# Competitive feature analysis and product direction

**Reviewed:** 2026-09-27
**Product:** Relay — an evidence-first marketing-email platform for Shopify brands
**Method:** source review, local runtime smoke test, integration-suite review, and comparison against public product documentation from Klaviyo, Customer.io, Shopify Email, and Mailchimp.

This is deliberately not a feature-counting exercise. Relay's strongest product idea is that every delivery decision can be explained: a message was sent, skipped, deferred, blocked, or rejected for a recorded reason. Any new feature should preserve that property.

## What Relay already does unusually well

Relay is farther along than a typical early marketing-email application in the parts that determine whether a brand can trust it:

| Customer outcome | Relay capability | Why it matters |
| --- | --- | --- |
| “Why did this person receive (or not receive) an email?” | Transactional message-decision ledger records sent, skipped, deferred, rejected, and suppression outcomes. | Support, compliance, and operators can explain behaviour rather than guess. |
| “Will an automation send twice?” | Postgres queue with deduplication, `SKIP LOCKED` claiming, retries, dead-lettering, and idempotent API boundaries. | Durable behaviour under retries and concurrent workers. |
| “Can another tenant see or modify my data?” | Brand-scoped RLS plus a deliberately separate system/worker path. | Tenant isolation is enforced in the database rather than only in handlers. |
| “Can we trust unsubscribe and consent?” | Consent state, suppressions, confirmation page, RFC 8058 one-click unsubscribe, and email headers. | Protects sender reputation and makes a legal requirement operational. |
| “Can an agent accidentally blast our list?” | Permission scopes, campaign preflight, human approval boundary, audit log, and a send path that is centralised in the worker. | A useful AI/MCP interface without giving it unbounded send authority. |
| “Can we connect Shopify without a fragile install?” | OAuth state is session-bound, credentials are sealed, backfill/reconciliation exists, and webhook intake is verified and idempotent. | Handles real commerce integration failure modes. |
| “Are opens and revenue misleading?” | Bot/Mail Privacy Protection-style open classification, transparent attribution comparison, holdouts, and Shopify-order truth. | Avoids treating noisy proxy opens as customer intent. |

These are not background implementation details: they are Relay's differentiators. They should appear visibly in product copy, sales demos, and the interface (for example, through clear “why this happened” links wherever a message, flow run, or campaign metric is shown).

## Market comparison

| Area | Market pattern | Relay today | Product conclusion |
| --- | --- | --- | --- |
| Frequency caps | Klaviyo applies Smart Sending per channel and permits campaign/flow overrides. | Smart-sending windows, quiet hours, and decision reasons exist. | Keep the policy explainable and expose a per-message override with an audit reason. |
| Send-time optimisation | Klaviyo and Mailchimp schedule toward likely engagement times; Klaviyo distinguishes exploratory testing and a focused option. | Quiet-hour handling exists; no evidence-based per-person local-time optimisation. | Build as a measurable experiment, not a black-box “AI send time.” |
| Journey control | Customer.io offers event/condition waits, max wait times, segment membership behaviour, and exit conditions. | Versioned durable flows, branching, waits, simulation, and reporting are present. | Add `wait until`, exit rules, re-entry policy, and a legible flow-run timeline before adding a drag-and-drop canvas. |
| Experimentation | Major tools use holdouts, control groups, and variant reporting. | Holdout conversion measurement and attribution comparison exist. | Extend the same evidence model to campaign variants and deliverability-safe experiments. |
| Subscriber choice | Competitors support channel/topic preferences beyond a single global unsubscribe. | A secure unsubscribe path and suppressions are strong; preference centre/topic subscriptions are not yet a first-class product. | Highest-value trust/retention gap: add subscription topics and a self-service preference centre. |
| Browser behavioural data | Customer-data platforms commonly identify anonymous visitors then merge events after sign-up. | Public tracking intentionally accepts only known profiles, avoiding unauthenticated profile creation and surprise billing. | Preserve that safety rule; add an explicit opt-in anonymous identity/merge model instead of silently changing `/v1/track`. |
| Commerce content | Shopify-oriented products commonly surface catalogue/product blocks and recommendations. | Templates can render product-shaped data, but no first-party recommendation/catalogue decision service was found. | Add deterministic catalogue blocks first; defer predictive recommendations until the data contract is reliable. |
| Channels | Customer.io supports email, push, in-app, SMS, and webhooks. | Email is the deliberately mature channel; system has event/flow foundations. | Do not dilute the email reliability story prematurely. Design channel adapters only after preferences and delivery-decision semantics generalise. |

## Revealing competitor mechanics worth adopting

The most useful ideas are often hidden behind a friendly UI. Relay should copy the *mechanism*, while making its effects inspectable.

1. **Treat timing as a controlled experiment.** Klaviyo's Smart Send Time uses exploration and a focused mode; Mailchimp requires data before Send Time Optimization is available. Relay should record candidate time, chosen time, eligibility, confidence/data threshold, local timezone, control assignment, and outcome. It should fall back to a declared default instead of presenting a fabricated prediction.

2. **Make “wait” a state machine, not a timer.** Customer.io's wait-until conditions, maximum wait, and segment/exit semantics solve common journey problems: a person purchases before the reminder, never acts, or ceases to qualify. Relay needs durable conditions, an explicit timeout edge, and an audit event for why the run continued/exited.

3. **Offer subscription choice before the nuclear option.** A preference centre should let a recipient reduce frequency or opt out of topics such as launches, replenishment, education, and account messages. A global unsubscribe must remain immediate and inviolable. The decision ledger should capture the topic, old/new preference, proof token, and resulting eligibility.

4. **Separate bot-resistant metrics from conversion truth.** Relay already classifies machine opens and compares models. The next step is a reporting default that leads with delivered, clicked, and order-derived conversion/revenue; opens should be explicitly labelled as directional when privacy proxies may be involved.

5. **Publish cancellation and re-entry rules.** A journey that has no visible exit rule surprises operators. Each flow should show: trigger, eligibility, re-entry interval, active exit conditions, wait deadline, and resulting terminal state for each profile.

## Recommended delivery sequence

### Now: confidence and discoverability

- Surface the existing “delivery decision / reason” evidence in campaign, profile, and flow-run views.
- Clarify that the preference link currently resolves to global unsubscribe until topic preferences exist; do not label it “manage preferences” if it cannot manage choices.
- Make reporting show a bot-safe metric definition and explain attribution model selection inline.
- Preserve regression coverage for pinned template versions, Shopify callback session validation, idempotency replay, public tracking, and deliverability authorization. These were all areas where local contract verification is valuable.

### Next: high-confidence product gaps

1. **Subscription topics + preference centre.** Model topics per brand, explicit profile-topic consent/preferences, authenticated or signed-link preference page, and eligibility checks at send time. This materially reduces unsubscribes without weakening compliance.
2. **Flow exit/re-entry/wait-until.** Extend the existing immutable flow definition and worker state rather than bolting in a separate journey engine. Include a simulator path and explainable flow-run events from the first release.
3. **Campaign A/B experiments.** Start with deterministic variant assignment, a holdout/control option, safe sample-size and deliverability limits, attribution window, and a stop/declare-winner workflow. Never auto-escalate a “winner” without an operator-approved rule.
4. **Transparent send-time optimisation.** Use a minimum-data gate, recipient timezone with a documented fallback, control group, and outcome report. Ship it as an experiment flag, not a universal send setting.
5. **Shopify catalogue blocks.** Ingest stable catalogue fields, pin the product snapshot used by a send, and show a fallback when a product is unavailable. Add recommendation ranking only after the deterministic content path is trusted.

### Later: broaden only after the model generalises

- Explicit anonymous-browser identity and secure merge after sign-up/checkout.
- SMS, push, in-app, and webhook channels, only with channel-specific consent, frequency caps, suppressions, preference-centre support, and the same decision ledger.
- Warehouse/Reverse ETL connectors and richer destination exports.
- A visual flow canvas. It is a usability layer over correct flow semantics, not a replacement for them.

## Guardrails for every new feature

- No new sending path may bypass `apps/worker/src/send.ts` and its policy/decision recording.
- Every change must be tenant-scoped through the existing RLS-aware database path.
- Every eligibility, defer, skip, and exit must have a stable machine-readable reason plus human explanation.
- Consent or suppression must always win over growth or optimisation logic.
- Feature flags and experiments must retain an auditable assignment and holdout/control group.
- Shopify reconciliation and webhook redelivery must remain idempotent.

## Primary sources consulted

- [Klaviyo: Smart Sending](https://help.klaviyo.com/hc/en-us/articles/115002779311)
- [Klaviyo: Personalized Send Time](https://help.klaviyo.com/hc/en-us/articles/45231714007323)
- [Klaviyo: Smart Send Time](https://help.klaviyo.com/hc/en-us/articles/360029794371)
- [Customer.io: wait-until conditions](https://docs.customer.io/journeys/wait-until/)
- [Customer.io: segment behaviour](https://docs.customer.io/journeys/segments/)
- [Customer.io: campaign exit conditions](https://docs.customer.io/journeys/campaign-exit-conditions/)
- [Shopify: marketing automations](https://help.shopify.com/en/manual/promoting-marketing/create-marketing/automation-tools)
- [Shopify: email marketing analytics](https://help.shopify.com/en/manual/promoting-marketing/analyze-marketing/shopify-email-analytics)
- [Mailchimp: send-time optimization](https://mailchimp.com/help/use-send-time-optimization/)
- [Mailchimp: customer journey reporting](https://mailchimp.com/help/about-customer-journey-reports/)

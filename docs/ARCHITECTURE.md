# Relay — Research, Architecture and Risk Register

**Version:** 1.0 (full-platform pivot) · **Date:** 2026-09-25
Supersedes the read-only monitor design in `docs/archive/`.

Evidence labels: **V** = verified from a primary source or our own measurement. **I** = inference. **H** = hypothesis to test.

---

## 0. The one-paragraph answer

Relay is an email marketing platform for Shopify brands and the agencies that run them. Sending email is a solved, commodity problem: Amazon SES costs $0.10 per 1,000 messages (V). What users complain about is **trust**. They are billed for dormant and bot profiles, suspended without explanation, shown inflated attribution, left to guess why a flow skipped or duplicated, and locked in (V, forum research §4). Relay's differentiator is therefore not "more features". It is **a platform whose numbers, bills and enforcement decisions are all explainable from evidence**:

- Every send, skip, suppression, throttle and attributed dollar has a trace a user (or an AI agent) can inspect.
- Billing counts only profiles you actually message.
- Enforcement is shown before it happens.
- Everything is exportable.

---

## 1. Reframing

| | |
|---|---|
| Stated problem | "Build a full Klaviyo-class platform every marketer and agency can rely on." |
| Real problem | Marketers do not lack features. They lack **reliability they can verify**: correct sends, honest metrics, predictable bills, fair enforcement. |
| Success number | (H) 10 agencies × 5 brands each sending production mail for 90 days with: spam rate < 0.1%, zero duplicate-send incidents, attribution within ±10% of Shopify order truth, zero surprise bills. |
| Assumptions dropped | (1) "We need our own MTA": no, use SES/SMTP behind an interface. (2) "We need Kafka + ClickHouse on day one": no, Postgres is fine below ~100M events (V: ClickBench gap appears at 100M+ rows). (3) "Agency multi-account is the wedge": no, Klaviyo Portfolio gives it away free (V). (4) "Opens are engagement": no, Apple MPP broke that (V). |

## 2. What already exists

| Thing | Verdict |
|---|---|
| Amazon SES (V: $0.10/1k, dedicated IP $24.95/mo) | **Reuse** as the production sending backend. |
| MJML (MIT, V) | **Reuse** for responsive template compilation. |
| Postal (MIT) / KumoMTA (Apache-2.0) | Fallback if SES ever blocks us. Do not write an MTA. |
| Dittofeed (MIT) | Closest open-source architecture (journeys + segments, Temporal + ClickHouse). Its multi-tenancy is closed source and development has slowed (V). We borrow ideas, not code. |
| listmonk, Keila, Plunk, useSend, BillionMail | AGPL. Viral for SaaS modifications. Do not fork. |
| Mautic (GPL-3) | PHP monolith, single-tenant. Not a fit. |
| Shopify Messaging | Free for 10k emails a month (V). Small merchants have a free alternative, so Relay targets growing brands and agencies. |
| **Gap nobody fills in open source** | Native Shopify integration + agency multi-tenancy + explainability (V: no open-source project found with a real Shopify integration). |

**Measurement (V, `docs/archive/dns-measurement-2026-09-25.txt`):** 26 of 40 well-known Shopify brands publish DKIM records that point at the same SendGrid-hosted account (u161779), and 16 of them use Klaviyo's `kl`/`kl2` selectors. This fits a market dominated by one vendor, which is itself a signal of lock-in pain. That these records belong to Klaviyo is a strong inference, not verified.

## 3. Analogy map

| Domain | Problem | Solution | Principle | Used in Relay |
|---|---|---|---|---|
| Toyota (jidoka) | Defects propagate down the line | Stop the line automatically | Halt on anomaly | Per-brand circuit breaker on complaint/bounce rate |
| TCP (Jacobson 1988) | Unknown capacity | Slow start, AIMD | Probe, then back off hard | Domain warm-up ramp and per-mailbox-provider throttles |
| Double-entry bookkeeping | Money must be explainable | Every entry has a counter-entry and a source | Ledger, not counters | Attribution ledger, billing meter ledger |
| Clinical trials | Correlation ≠ causation | Randomised control group | Holdouts | Built-in flow/campaign holdout groups |
| Direct mail (Hopkins 1923) | Which ad worked? | Keyed responses | Attribute per variant | Signed click tokens per message × link |
| Immune memory | Don't get sick twice | Permanent antibodies | Deny list | Global and per-brand suppression, applied before every send |
| Databases (WAL) | Crash safety, audit | Append-only log | Event log + projections | Immutable events, correctable projections |
| Aviation | Known critical steps fail | Checklists | Pre-flight | Send preflight: auth, suppression, consent, content, volume |
| Segment Centrifuge (V) | One slow destination blocks all | Per-destination state, not per-destination queue | Fairness isolation | Per-tenant fair job queue |

## 4. The missing abstraction

**Every outbound message is a *decision* with a recorded reason.**
Klaviyo-class systems model "sends". Relay models a `delivery_decision`: for each (profile, message) it records the checks that ran and their outcome. Checks include suppression, consent, frequency cap, re-entry guard, quiet hours, circuit breaker and the flow's own conditions. The outcome is `sent | skipped(reason) | deferred(until)`.

This single abstraction removes four pain points at once:
- "Why didn't my flow send?" You read the trace.
- Duplicate sends. The idempotency key is part of the decision.
- Opaque throttling. A throttle is just a decision with a reason.
- Agent safety. An agent can ask *why* without being able to act.

The same idea applies to money: **attributed revenue is a ledger entry linking an order to a specific, human, non-bot click**, with the model and window shown next to it.

## 5. Counterexamples (what the evidence disproved)

- **"Open rate is a KPI"**: disproved by Apple MPP background fetches (V). Opens are recorded with `is_machine` and excluded from engagement by default.
- **"Clicks are human"**: disproved by security scanners (V, Klaviyo's own community manager). Bot-click classifier at ingest.
- **"Webhooks are enough for Shopify"**: disproved (V). Shopify drops and reorders them and removes the subscription after 8 failures. Relay needs a fast acknowledgement, deduplication, and nightly reconciliation.
- **"Pre-aggregated counters make segments fast"**: disproved by Klaviyo's Cassandra experience (V*). Use query-time evaluation with an incremental dirty set.
- **"Temporal is required for flows"** (my earlier suggestion, now **revised**): Temporal adds an operational service and a history cap of 51,200 events per workflow (V). Relay's flows are simple state machines, so a **Postgres durable-timer engine** is enough. Each flow run is a row with `next_run_at`, claimed with `FOR UPDATE SKIP LOCKED`. It is easier to trace and one less service to run. Revisit if flow volume exceeds ~50M active runs.
- **"A shared IP pool protects small senders"**: only partly true. Gmail tracks reputation mostly by domain (V). Each brand must bring an aligned DKIM domain. The platform cannot lend its reputation.

## 6. Solution families

| Family | Idea | Strength | Weakness | Verdict |
|---|---|---|---|---|
| Conventional | Clone Klaviyo feature for feature | Familiar | Years of work; no differentiation | Reject as a strategy; keep the parity baseline |
| Fork | Fork Dittofeed | Fast start | Multi-tenancy closed; stack mismatch | Reject |
| Architectural (**chosen**) | Evidence-first platform: decision ledger + explainable billing, on commodity sending | Solves the top pain points structurally | More upfront design | **Build** |
| Radical | No sending at all; monitor Klaviyo (old PRD) | Tiny build | User rejected it | Parked in the archive |
| Hybrid | Relay as the brain, customer's own SES account as the sender (BYO-SES) | Customer owns reputation and cost | Setup friction | **Supported** through the provider interface |

## 7. Recommended architecture

**One sentence:** a modular TypeScript monolith (API + worker + MCP) over Postgres, with a pluggable sending provider, where every send, skip and dollar is a recorded decision.

```text
          Browser (Next.js)      AI agents (MCP / plugin)     Shopify
                 │                        │                      │ webhooks (HMAC)
                 ▼                        ▼                      ▼
        ┌──────────────────────────── API (Fastify) ─────────────────────────┐
        │ auth · RBAC · org→brand tenancy · idempotency · rate limits · audit │
        └───────┬───────────────────────────────┬────────────────────────────┘
                │ transactional writes + outbox  │ fast ack → ingest table
                ▼                                ▼
        ┌─────────────── PostgreSQL (RLS per brand) ────────────────┐
        │ profiles · events (partitioned) · segments · flows ·       │
        │ flow_runs(next_run_at) · campaigns · decisions · suppress  │
        │ jobs(queue) · outbox · ledgers · audit                     │
        └───────┬────────────────────────────────────────────────────┘
                │ SKIP LOCKED, fair per brand, priority lanes
                ▼
        ┌──────────────────────── Worker ───────────────────────────┐
        │ ingest→identity→segments(dirty set)→flow engine→         │
        │ preflight→render(MJML)→sign(DKIM, RFC 8058)→provider     │
        │ feedback: bounces(RFC 3463)·complaints(ARF)·clicks(bot)  │
        │ breakers · warm-up · reconciliation · attribution · meter │
        └───────┬───────────────────────────────────────────────────┘
                ▼
        Sending provider: SES (prod) · SMTP (dev/BYO) · log (test)
```

### Why each part exists

| Part | Failure it prevents |
|---|---|
| Org → brand tenancy with RLS | One agency client seeing another's data (contracts forbid mixing, V) |
| Decision ledger | Unexplained skips and duplicates (forum theme 7) |
| Preflight gate | Sending without SPF/DKIM/DMARC, which Gmail and Microsoft now reject (V) |
| RFC 8058 + instant suppression | Missing Yahoo's 2-day and Gmail's 48h deadlines; CAN-SPAM/CASL liability (V) |
| Circuit breaker at 0.1% complaints / 5% bounces | Account-wide SES pause at 0.5% / 10% (V) that would hurt every tenant |
| Warm-up ramp | New-domain accelerated enforcement at Gmail (V) |
| Bot / MPP classifier | Inflated engagement and attribution (V) |
| Attribution ledger + holdouts | "Revenue massively inflated vs GA4" (V) |
| Billable = messaged profiles | Pricing is the #1 complaint at 39% (V) |
| Form protection (honeypot + token + rate limit + double opt-in option) | Bots becoming billable profiles (V) |
| Correctable order events (upsert by order ID) | Frozen order data and missing tags (V) |
| Reversible identity merges | Permanent duplicate profiles (V) |
| Flow export/import as JSON | Lock-in (V) |
| Fair per-brand queue | One big send starving everyone's real-time flows (Centrifuge, V) |
| MCP with scoped keys and human approval for sends | Agents mass-mailing by accident or when compromised |

## 8. Attacks and mitigations

| Attack or failure | Mitigation |
|---|---|
| 10× Black Friday load | Priority lanes (flows before campaigns); campaign sends are chunked and resumable; horizontal workers |
| 100× (1B events) | `EventStore` interface: move events to ClickHouse; Postgres keeps profiles and memberships (Klaviyo/PostHog pattern, V) |
| Worker crash mid-send | Every send has idempotency key `(message_id, profile_id)` with a unique constraint; the provider message ID is stored |
| Duplicate Shopify webhook | Unique `(source, external_id)` on ingest; reordering by `triggered_at` |
| Tenant sends phishing | Onboarding review state; new tenants capped; URL domain checks; breaker; audit log |
| Account takeover (Mailchimp/SendGrid incidents, V) | Passkeys supported; MFA required for owners; export and new-API-key alerts in the audit log |
| Compromised or over-eager AI agent | Scoped API keys; `campaigns:send` scope off by default; send requires human approval; all agent actions audited |
| Spam-trap hit, complaint spike | Breaker auto-pauses the brand, the user sees the exact numbers, a human can override with a recorded reason |
| SES account-wide penalty | Per-brand configuration sets; BYO-SES option; the breaker stops a brand long before account thresholds |
| GDPR erasure | `customers/redact` + API erasure: delete the profile, keep a hashed suppression entry (documented legal basis) |
| Data-model bug | Raw events are immutable, so projections can be replayed |

## 9. Riskiest assumptions and experiments

| # | Hypothesis | Experiment | Pass | Fail → |
|---|---|---|---|---|
| E1 | Agencies will switch for explainability + fair billing | 10 agency demos of the decision trace and bill forecast | ≥ 3 paid pilots | Revisit positioning |
| E2 | Our bot-click classifier cuts false engagement | Seed-list sends through Proofpoint/Mimecast-protected inboxes | ≥ 90% of scanner clicks flagged, ≤ 2% of human clicks flagged | Tune signals |
| E3 | Postgres segments stay fast | Load 20M events / 1M profiles; time a 5-condition segment | p95 < 2 s | Move events to ClickHouse |
| E4 | Our attribution matches Shopify truth | Compare the ledger against Shopify orders for pilot brands | within ±10% | Adjust model defaults |
| E5 | New brands warm up without spam-foldering | Gmail Postmaster data during the ramp | spam rate < 0.1% | Slow the ramp |

## 10. MVP → production → future

- **MVP (this repository):** tenancy, auth, profiles/events/track API, Shopify app (OAuth, webhooks, GDPR, backfill), segments, templates (MJML + Liquid), campaigns, flows engine, decision ledger, preflight, suppression, RFC 8058, DKIM, SES/SMTP providers, bounce/complaint/click handling, bot/MPP classification, breakers, warm-up, attribution, billing meter, forms, exports, audit, MCP server and Claude Code plugin, web UI.
- **Production:** SES configuration sets per brand, KMS, multi-AZ, Terraform, OpenTelemetry, SOC 2 controls, Shopify protected-customer-data L2 review, human support SLA.
- **Future:** SMS (TCPA quiet hours by recipient location), ClickHouse event store, predictive models *only with holdout-validated lift*, white-label reports.

## 11. What NOT to build

- An MTA. Use SES, Postal or KumoMTA.
- Pre-aggregated counters for segments.
- AI "recommendations" that decide sends. AI can draft; humans approve.
- Opens-based engagement or attribution defaults.
- Billing on stored profiles.
- Kafka, Kubernetes or microservices before measured need (Segment merged 140 services back into one, V).

## 12. Decisions taken by default (reversible)

| Decision | Default | Why |
|---|---|---|
| Stack | TypeScript, Fastify, Next.js, Postgres | One language across API, worker, MCP and UI |
| Flow engine | Postgres durable timers | Simpler than Temporal at MVP scale (§5) |
| Sending | SES in prod, SMTP (Mailpit) in dev | Cheapest proven option |
| Billing unit | Monthly unique profiles *messaged* | Addresses the #1 pain point |
| Attribution default | Human click → order within 3 days (configurable), MPP/bot excluded | Honest by default |
| Agent access | MCP server; drafts free, sends need approval | Safety |
| Name | Relay | Kept from the original docs |

## 13. Open decisions for the owner

1. Pricing numbers (the model is chosen; the price is not).
2. Legal: DPA text, retention periods, suppression retention basis.
3. Whether to apply for Shopify protected-customer-data L2 now (needed for public App Store distribution).
4. SMS in the first release or later.

## 14. Sources

- Gmail sender guidelines: https://support.google.com/a/answer/81126 · FAQ https://support.google.com/mail/answer/14229414
- Yahoo sender best practices: https://senders.yahooinc.com/best-practices/
- Microsoft 550 5.7.515: https://support.microsoft.com/en-us/outlook/fix-ndr-error-550-5-7-515-in-outlook-com
- RFC 8058: https://www.rfc-editor.org/rfc/rfc8058.html · DMARCbis RFC 9989: https://www.rfc-editor.org/info/rfc9989
- SES enforcement: https://docs.aws.amazon.com/ses/latest/dg/faqs-enforcement.html · pricing https://aws.amazon.com/ses/pricing/
- Shopify compliance webhooks: https://shopify.dev/docs/apps/build/compliance/privacy-law-compliance · webhooks https://shopify.dev/docs/apps/build/webhooks · protected data https://shopify.dev/docs/apps/launch/protected-customer-data · bulk ops https://shopify.dev/docs/api/usage/bulk-operations/queries
- Klaviyo on ClickHouse: https://clickhouse.com/blog/how-klaviyo-uses-a-192-node-clickhouse-cluster-for-real-time-segmentation-and-personalization
- Segment Centrifuge: https://www.twilio.com/en-us/blog/archive/2018/introducing-centrifuge/
- Temporal limits: https://docs.temporal.io/workflow-execution/limits
- Klaviyo Portfolio: https://www.klaviyo.com/features/portfolio
- Klaviyo review study (competitor-authored): https://www.omnisend.com/blog/klaviyo-reviews-research/
- Pain-point threads: https://community.shopify.com/t/anyone-else-getting-screwed-by-klaviyos-pricing/561275 · https://community.klaviyo.com/marketing-30/klavyio-sending-the-same-flow-email-to-the-same-profile-10-times-within-a-few-minutes-12539 · https://community.klaviyo.com/marketing-30/a-sudden-increase-in-bot-activity-12196
- Apple MPP: https://www.apple.com/legal/privacy/data/en/mail-privacy-protection/

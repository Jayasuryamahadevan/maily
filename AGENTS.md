# Relay — AI engineering handoff

This is the starting point for an AI or engineer working in this repository. Read it before
changing code. It is deliberately a map rather than a substitute for the source: it tells you
which rules are non-negotiable, where behaviour lives, and how the parts fit together.

## 1. What this product is

Relay is an evidence-first email-marketing platform for Shopify brands and the agencies that run
them. It is not merely an email sender. Its product promise is that every important outcome is
inspectable:

- why an email was sent, skipped, deferred, or failed;
- what recipient audience was actually used;
- how a send was limited or paused;
- which human clicks led to attributed revenue; and
- which profiles are billed (monthly unique *messaged* marketing recipients).

The key abstraction is a **delivery decision**. Every outbound email passes a single worker
pipeline that gathers facts, makes a preflight decision, and stores the decision/checks with the
message. Preserve this property whenever adding a sending path. Do not add a direct provider call
outside `apps/worker/src/send.ts`.

The intended production stack is PostgreSQL + Fastify API + durable worker + Next.js control
plane, using SES for sending. SMTP + Mailpit are the local-development defaults. Shopify is the
commerce source of truth; its webhooks are treated as at-least-once and possibly out of order.

The broader product rationale and explicit non-goals live in
[`docs/ARCHITECTURE.md`](docs/ARCHITECTURE.md). Read its sections 4, 7, 8, and 11 before making a
foundational design change.

## 2. Orientation: read in this order

1. This file.
2. [`README.md`](README.md) for local setup and the service diagram.
3. [`docs/API.md`](docs/API.md) before changing an HTTP contract.
4. The directly affected module and its tests.
5. [`docs/OPERATIONS.md`](docs/OPERATIONS.md) before changing configuration, sending limits,
   webhooks, persistence, deployment, or production health behaviour.

For a feature spanning several layers, also read:

| Feature | Read first |
| --- | --- |
| Segments or flow conditions | `packages/core/src/segment.ts`, `packages/db/src/segment-sql.ts` |
| Automation flows | `packages/core/src/flow.ts`, `apps/worker/src/flows.ts` |
| Campaigns | `apps/api/src/routes/campaigns.ts`, `apps/worker/src/campaigns.ts` |
| Email rendering/sending/tracking | `apps/worker/src/send.ts`, `packages/mail/src/*` |
| Auth, authorization, tenancy | `apps/api/src/auth.ts`, `packages/core/src/scopes.ts` |
| Shopify | `apps/api/src/routes/integrations.ts`, `apps/worker/src/shopify.ts`, `packages/shopify/src/*` |
| Reporting, exports, audit | `apps/api/src/routes/reports.ts`, `apps/worker/src/{attribution,exports}.ts` |
| Revenue opportunities | `packages/core/src/opportunities.ts`, `packages/db/src/opportunities.ts`, `apps/worker/src/opportunities.ts`, `apps/api/src/routes/opportunities.ts` |
| MCP / agent interface | `apps/mcp/README.md`, `apps/mcp/src/server.ts` |
| Web UI | `apps/web/AGENTS.md`, then the matching route and component |

The database migration files are the schema source of truth. Existing code is the behavioural
source of truth if a prose document and implementation disagree; repair the stale document as
part of the same change.

## 3. Repository map

```text
apps/
  api/          Fastify REST API: auth, authorization, route validation, request policy
  worker/       durable queue consumer: sends, flows, imports, Shopify, feedback, maintenance
  web/          Next.js 16 / React 19 control plane (browser → same-origin /api proxy)
  mcp/          MCP server exposing one scoped Relay brand to an AI client
  shopify-app/  Shopify app manifest plus the customer-events pixel extension
packages/
  core/         pure domain rules, DSLs, preflight, crypto/tokens, scopes, metrics
  db/           SQL migrations and PostgreSQL data-access helpers / durable queue
  mail/         Liquid + MJML rendering, email composition/DKIM, providers, tracking, feedback
  sdk/          typed HTTP client used chiefly by the MCP server/integrations
  shopify/      OAuth, GraphQL, bulk operations, webhook checks, commerce mappers
docs/           architecture, API contract, production runbook
infra/postgres/ initial Postgres roles used by Docker development
scripts/smoke.ts end-to-end local-stack verification
plugin/         optional Claude Code plugin and Relay-specific skills
```

It is a pnpm 11.7 workspace, ESM, Node 22+, and strict TypeScript. Imports in TypeScript source
use `.js` specifiers. The root `tsconfig.json` intentionally covers server/packages/scripts; the
Next application has its own `apps/web/tsconfig.json`.

## 4. Runtime topology and ownership

```text
Next.js browser UI ─┐
MCP client ────────┼──> Fastify API ── transactional writes/jobs ──> PostgreSQL
Shopify/SES ───────┘             │                                      │
    webhooks / tracking          └─ fast acknowledgement                  ▼
                                                          worker claims jobs (SKIP LOCKED)
                                                                    │
                                                       SES in prod / SMTP+Mailpit in dev
```

### API (`apps/api`)

The API owns synchronous transport policy only:

- session/API-key authentication, CSRF, scopes and organization/brand membership;
- Zod request validation, error normalization, pagination/camelCase serialization;
- PostgreSQL-backed request rate limits and POST idempotency;
- synchronous CRUD plus enqueuing durable work in the same transaction;
- fast, verified acceptance of Shopify/SES webhooks and public tracking/form endpoints.

`src/main.ts` is the route registration graph. `src/http.ts` owns the `route()` helper and API-wide
response conventions. Add a route via that helper rather than calling `app.*` directly, except
when a deliberately special transport concern requires it (such as raw-body webhook handling).

Route modules and their responsibility boundaries:

| Module | Owns |
| --- | --- |
| `auth.ts` | magic links, sessions, MFA/TOTP, passkeys, current principal |
| `orgs.ts` | organizations, brands, memberships, API keys, portfolio/billing |
| `profiles.ts` | profiles, consent, events, import staging, merge/revert, explain view |
| `content.ts` | lists, segment definitions/memberships, templates and rendering preview |
| `campaigns.ts` | campaign drafts, preflight, approval/scheduling lifecycle, reports |
| `flows.ts` | flow draft/version/activation lifecycle, simulation, trace/report/import/export |
| `deliverability.ts` | domains/DNS, suppressions, breakers and manual resume |
| `public.ts` | tracking redirects, unsubscribe, forms and public event capture |
| `integrations.ts` | Shopify OAuth/settings and incoming Shopify/SES webhooks |
| `reports.ts` | aggregate reports, attribution, billing, exports and audit |
| `opportunities.ts` | revenue-opportunity snapshots, refresh, dismissals, agency roll-up |
| `operations.ts` | read-only marketing operating brief |

### Worker (`apps/worker`)

The worker owns every potentially slow or retryable side effect. `src/jobs.ts` is the definitive
job-kind → handler map. Every handler must be idempotent because delivery is at least once.
`src/scheduler.ts` periodically enqueues deduplicated jobs and reaps expired leases; it is safe to
run in every worker replica.

There are three lanes:

- `realtime`: event processing and flow progress;
- `bulk`: campaigns and Shopify backfills;
- `maintenance`: breakers, domains, privacy, exports and cleanup.

`packages/db/src/queue.ts` uses `FOR UPDATE SKIP LOCKED`, durable leases, retry/backoff, dead
lettering, and a per-brand fairness attempt. `apps/worker/src/main.ts` renews a job's lease every 40 s
(`heartbeat()`); `complete()`/`fail()` only apply while `locked_by` and `attempts` still match. A
handler that loses its lease receives an aborted signal and must stop (campaign batches do). Never replace it with in-memory counters or timers.
When a request changes state and needs asynchronous work, insert the job using `enqueue()` inside
the same database transaction as the state change.

### Database (`packages/db`)

Postgres is both primary data store and queue. Migrations in `packages/db/migrations/` run in
lexicographic filename order under an advisory lock, each in its own transaction. They are
append-only history: never edit an applied migration; add a new, sequentially named SQL migration.

The roles matter:

- `relay_app` is RLS-enforced. In API tenant work, use
  `ctx.db.brand(brandId, async tx => ...)` to set transaction-local `relay.brand_ids`.
- `relay_worker` has `BYPASSRLS` to claim cross-brand work. Worker queries must still always
  constrain tenant rows with `brand_id`.
- API `ctx.sys` uses the worker credential only for authentication lookups, token-authorized public
  endpoints, and webhook intake. Do not use it as a shortcut around tenant authorization.
- `relay_owner` is migration-only (`DATABASE_URL_OWNER`).

The most important table families are:

| Concern | Tables |
| --- | --- |
| Tenancy/auth | `users`, `organizations`, `memberships`, `brands`, `sessions`, `api_keys` |
| Customer data | `profiles`, `profile_merges`, `suppressions`, `lists`, `list_members`, `events`, `orders` |
| Audience | `segments`, `segment_members`, `dirty_profiles` |
| Content/send decisions | `templates`, `template_versions`, `campaigns`, `campaign_recipients`, `messages`, `message_events` |
| Flows | `flows`, `flow_versions`, `flow_runs`, `flow_run_steps`, `flow_entry_rejections` |
| Deliverability/accounting | `sending_domains`, `deliverability_daily`, `enforcement_actions`, `daily_send_capacity`, `attributions`, `billing_usage` |
| Integration/operations | `integrations`, `inbound_webhooks`, `privacy_requests`, `exports`, `jobs`, `audit_log`, `idempotency_keys` |
| Advice/projections | `opportunity_snapshots` (worker-written aggregates), `opportunity_dismissals` |
| Privacy | `erased_addresses` (hash-only proof of erasure; checked on every send and re-subscribe) |

Raw inbound events are immutable. Derived memberships, rollups, reports, and attribution are
projections that can be recomputed. Prefer recording a new correction/audit/decision over mutating
history invisibly.

### Core, mail, Shopify, SDK, MCP

- `@relay/core` must stay side-effect-free. It provides pure validation and evaluation of segment
  and flow DSLs, preflight decisions, delivery limits, metrics, cryptography and scopes. It is the
  correct place for a deterministic business rule that must agree in API, worker, UI/MCP, and tests.
- `@relay/mail` renders Liquid then MJML/HTML, lints, instruments links/pixels, constructs a
  DKIM-signed MIME message, and hands the exact raw bytes to SMTP or SES. It never decides whether
  a message is allowed to send.
- `@relay/shopify` is a transport/mapping library. API accepts verified OAuth/webhooks quickly;
  worker processes them durably, de-duplicates and reconciles with Shopify.
- `@relay/sdk` is the typed API client. Preserve API-idempotency support when adding a mutating SDK
  call.
- `@relay/mcp` is a constrained API client, not a second business-logic implementation. Its server
  only exposes tools whose scopes allow them. Default agent keys can read and draft but cannot
  activate flows, approve/resume/cancel campaigns, erase/unsubscribe profiles, clear suppression,
  or resume deliverability. Keep that human-control boundary intact.

## 5. Critical end-to-end flows

### A. Any marketing email

```text
campaign/flow/test job
  → sendMessage() claims (brand_id, idempotency_key)
  → gather profile + brand + template + domain + suppression/capacity facts
  → core decide() records a send / skip / defer decision and all checks
  → render Liquid/MJML; add unsubscribe, tracking links/pixel, MIME + DKIM
  → atomically reserve brand + platform capacity
  → provider hand-off under status=sending
  → atomically record sent result, daily metrics, billing meter, Received Email event
```

The sole implementation is `apps/worker/src/send.ts`.

Important semantics:

- The message idempotency key has at-most-once behaviour. If a worker died after provider
  hand-off, retrying finds `sending`, records `failed` as ambiguous, and **does not resend**.
- Ownership of a message is an exclusive claim: a random `claim_token` plus lease on the
  `messages` row. Every status write checks the token. The per-profile advisory lock, the
  smart-sending re-check (which counts in-flight `sending` messages), the capacity reservation and the
  move to `sending` happen in one transaction, so concurrent callers cannot both reach the provider.
- Provider errors are either definite (never accepted: SMTP 4xx/5xx reply, SES 4xx/throttling,
  connection never opened), which requeue and release capacity, or ambiguous (timeout/reset after
  hand-off, SES 5xx, no MessageId), which are recorded as failed `ambiguous:` and never resent.
- `sent` + provider id are persisted immediately after hand-off; rollups, billing and the Received
  Email event complete exactly once via `accounting_pending`.
- Tests bypass audience/consent checks only; they do not bypass auth or suppression.
- Marketing sends require subscribed consent, no suppression, approved/eligible brand, aligned
  verified domain (except the explicit local SMTP development escape hatch), quiet-hours/smart-send
  eligibility, and capacity. Holds are decisions too.
- Capacity is reserved immediately before provider hand-off and released only when the provider
  definitely rejected the message. This fails closed rather than exceed a quota or duplicate mail.
- Web pixels/links are classified for MPP/scanners/bots. Do not treat raw opens or bot clicks as
  default engagement or attribution evidence.

### B. Campaign lifecycle

```text
draft → preflight → schedule
                 └→ pending_approval (when the actor lacks campaigns:send)
human approval → scheduled → worker snapshots audience → sending → sent
```

`prepareCampaign()` snapshots recipient rows once before dispatching batches, so audience
membership churn cannot change or duplicate a send mid-campaign. Segment versions are pinned at
approval; a changed segment invalidates approval and returns the campaign to `pending_approval`.
Campaign sends run in 500-recipient batches on the bulk lane. Pausing takes effect between
messages; do not make campaign status changes that bypass these transitions.

### C. Event → flow run → delivery trace

```text
event ingest → event.process job → exits waiting runs / resumes wait nodes / enters matching flows
             → flow.advance job → pure core step() → wait, branch, update profile, send, or exit
             → flow_run_steps trace + messages.decision explain every transition
```

Flow definitions are DAGs. `packages/core/src/flow.ts` validates node limits, references,
durations, percentage splits, re-entry, and rejects cycles because a cycle could produce unbounded
mail. The pure `step()` interpreter must not gain database/provider side effects. The worker owns
persistence and effect execution in `apps/worker/src/flows.ts`.

Live flows send the template versions pinned on their flow version (`flow_versions.template_versions`,
set at activation or live edit). A template edit does not reach live mail until a human with
`flows:activate` adopts it (`refresh-content`), and a segment edit that affects a live flow also needs
`flows:activate`. Run status writes are guarded (`status IN` live states), so terminal states are
sticky and a concurrent exit can't be undone; `mayAct()` re-checks the run before every send. An
event that arrives while a run is leased is stored on `flow_runs.pending_event_*` and applied on the
next tick.

Flow versions are immutable for an existing run: editing a live flow creates a new version, while
existing runs finish the version that started them. Flow-entry idempotency, advisory locking, and
re-entry policy jointly prevent duplicate run entry. `flow_run_steps` and `flow_entry_rejections`
are product features, not debug noise—do not remove them.

### D. Shopify and SES feedback

Backfill/reconcile emit the same order events as webhooks under fixed per-order keys; old or
backfilled events never drive flows. Refunds are a ledger (`order_refunds`) keyed by refund id, in
shop currency. Compliance requests fan out to every brand that ever held a shop
(`shopify_shop_brands`). Webhooks must be fresh (Shopify triggered-at ≤ 72 h; SNS ≤ 2 h).

Webhook HTTP handlers validate the exact raw bytes, store a deduplicated `inbound_webhooks` row,
enqueue work, and return promptly. Worker code performs the business work. Shopify delivery may be
duplicated, reordered, or dropped; keep unique external ids and reconciliation/backfill working.
SES feedback updates message evidence, suppression/deliverability projections, and breaker input.
In production SES SNS topic ARNs must be allowlisted (`SES_SNS_TOPIC_ARNS`), not merely signed.

### E. Profiles, segments and imports

Profile changes mark `dirty_profiles`; the worker incrementally recomputes affected segments.
Time-relative segments receive a periodic full evaluation. Segments evaluate in dependency order; each
runs under a savepoint, so a broken segment is marked `eval_status='error'` without blocking the
others. Membership ids must be UUIDs, and both evaluators follow the value grammar documented in
`packages/core/src/segment.ts` (the SQL side is migration 0019's `relay_seg_*` helpers). A segment definition has two evaluators:
pure in-memory logic in `@relay/core` and SQL compilation in `@relay/db`. Keep them equivalent and
extend their shared tests together.

CSV sources are sensitive data. Uploads are bounded, staged, and parsed only by the worker; raw
sources are removed after success, validation failure, expiry, or exhausted retries. Imports create
`never_subscribed` profiles unless the caller explicitly attests to a documented consent source.
Never add a route that silently bulk-subscribes contacts. Lifting an `unsubscribe` suppression requires
fresh consent evidence (`packages/db/src/profiles.ts`); complaints and erasures are never lifted.
Browser events (`/v1/track`) may only carry links to the brand's own hosts (`apps/api/src/browser-urls.ts`),
because event properties can reach email hrefs.

## 6. Non-negotiable safety and security invariants

1. **Tenant isolation first.** Every tenant row query has a brand constraint and API data access is
   inside `db.brand`. Never accept a brand id merely because it appeared in client input; call
   `requireBrand()` with the appropriate scope.
2. **No bypass of `sendMessage()`.** It is the enforcement, idempotency, auditability, and quota
   boundary for outbound email.
3. **Suppression wins.** Unsubscribe, complaint, hard bounce/global invalid address, and manual
   suppression are enforced immediately before send. A removal policy must require fresh consent
   where applicable.
4. **Humans retain high-impact control.** Agent keys draft by default. They may pause a campaign or
   flow (a safety action), but not cancel, resume, activate, adopt new flow content, or edit segments
   used by live flows. An agent key can only mint agent keys within its own scopes. Org membership
   changes follow `apps/api/src/membership-policy.ts`: brand-restricted admins stay within their own
   brands, and only owners manage owners. Do not expand agent/MCP
   powers or auto-approve live sends/flows without a deliberate product/security decision.
5. **Use durable state, not process memory.** Scheduling, limits, dedupe, run state and retries
   must survive restarts and multiple workers.
6. **Make writes retry-safe.** Use database uniqueness, explicit idempotency keys, transactional
   enqueue, and/or advisory/row locks as appropriate. Never assume a webhook or job arrives once.
7. **Record explanations.** A skip/defer/throttle/entry rejection should have a structured reason
   that can reach profile explain, audit, campaign/flow reports, or deliverability UI.
8. **Do not leak secrets or personal data.** Never log OAuth/DKIM secrets, raw webhook bodies,
   message HTML, imported CSV source, magic links, API keys or full sensitive profile payloads.
9. **Public endpoints are hostile input.** Keep bounded body sizes, raw-body signature checking,
   rate limits, token purpose validation, and safe redirects. An unsubscribe GET must never
   unsubscribe—scanner prefetching is expected.
10. **Production fails closed.** Do not weaken required HTTPS, trusted-proxy, SES, quota, DNS or
    topic-allowlist validation merely to make a deployment start.

## 7. API and authorization conventions

- Public contract: `docs/API.md`; runtime summary: `GET /openapi.json`.
- JSON is camelCase. Internally, SQL rows are snake_case and `camel()` in `apps/api/src/http.ts`
  serializes ordinary fields. Its allowlist intentionally does not recursively rename free-form JSON
  documents such as `properties`, `definition`, `decision`, `evidence`, or `payload`.
- Browser authentication is an HttpOnly `relay_session` cookie. Mutating browser requests must send
  `x-relay-csrf`; API keys use `Authorization: Bearer rk_live_...`.
- Authenticated POSTs support `Idempotency-Key` (valid range/pattern in `idempotency.ts`). Preserve
  this for new state-changing endpoints and make the endpoint replay safe.
- Use Zod schemas at the route edge; return a `RelayError` for intentional client errors. The shared
  error handler maps known errors and database constraint errors to stable API responses.
- Lists use cursor pagination and `{ data, nextCursor }`.
- Add the narrowest `Scope` needed in `@relay/core/src/scopes.ts`, enforce it with
  `requireBrand()`, and document any public contract change in `docs/API.md`.
- API keys are bound to one brand. User membership may also be limited to a subset of an
  organization’s brands. Staff access is intentionally read-only support access and is audited.

## 8. Adding or changing functionality safely

### Add an API capability

1. Put domain validation/rules in `@relay/core` if they are deterministic and shared.
2. Add a Zod schema and `route()` call to the appropriate `apps/api/src/routes/*` module.
3. Authorize every brand operation with `requireBrand(ctx, req, brandId, scope)`; use its result
   for actor/org id and transact through `ctx.db.brand`.
4. Write audit records for significant state/security changes.
5. Enqueue expensive/retryable work transactionally; do not perform it in the request thread.
6. Add/update unit or integration coverage and `docs/API.md`; update SDK/MCP/UI only if they expose
   the capability.

### Add a durable job

1. Choose a lane based on urgency and volume.
2. Call `enqueue(tx, kind, payload, { brandId, lane, dedupeKey })` inside the originating
   transaction. Design a dedupe key whose collision is genuinely safe.
3. Add an idempotent handler to `apps/worker/src/jobs.ts`.
4. Let queue retry/dead-letter policy handle transient faults. Throw `ProviderError` only for
   provider semantics that need its retry hint.
5. Add tests for duplicate execution and failure/retry where the effect is consequential.

### Change a table/schema

1. Add a new migration; do not rewrite a prior migration.
2. Consider backfill, RLS policy, indexing, nullable rollout, retention, and rollback/compatibility
   with code running during deployment.
3. Update DB helper types/queries, seed data if relevant, and integration coverage.
4. Run migrations on a local disposable database and use the owner connection only for migration.

### Add an event or metric

Add Relay-defined metric names to `packages/core/src/metrics.ts`. Follow the ingestion route through
`packages/db/src/events.ts` and `event.process`. Decide whether it may trigger flows, participate
in segments, attribution, reporting, or public tracking. Public tracking must not be allowed to
forge lifecycle/order/revenue metrics.

### Change segments or flow DSL

These are contracts used by stored JSON, UI, API, MCP and worker execution. Make a compatibility
plan first.

- Segment changes must update validation, in-memory matching, SQL compiler, fixtures/tests, and MCP
  DSL documentation (`apps/mcp/src/docs.ts`).
- Flow changes must update validation, pure interpreter, persisted worker execution, trace records,
  simulator, MCP DSL documentation, and tests. Maintain the no-cycle / bounded-send guarantees.

### Add or change a web screen

Read `apps/web/AGENTS.md` first. The web app is a thin control plane over the API. Use
`apps/web/src/lib/api.ts`, keep server/client boundaries deliberate, and match existing component
and loading/error patterns. Do not reimplement authorization or business rules in React. Any new
browser mutation must send the CSRF token through the existing client helpers.

### Change email/deliverability

Treat this as high risk. Follow one representative message from route → job → `sendMessage()` →
provider → feedback/reporting, then add a focused test. Preserve DKIM signing of final bytes,
DMARC-aligned From-domain checks, RFC 8058 one-click unsubscribe for marketing mail, tracking token
purpose separation, atomic daily-capacity reservation, and the explainable decision record.

## 9. Local development, verification and debugging

### First run

```sh
cp .env.example .env
# fill RELAY_MASTER_KEY, RELAY_SIGNING_KEY, SESSION_COOKIE_SECRET with random base64 values
docker compose up -d
pnpm install --frozen-lockfile
set -a; source .env; set +a
pnpm db:migrate
pnpm db:seed
```

Start API, worker and web in separate terminals, sourcing `.env` in every API/worker/MCP terminal:

```sh
pnpm --filter @relay/api dev
pnpm --filter @relay/worker dev
pnpm --filter @relay/web dev
```

Local endpoints: web `http://localhost:3000`, API `http://localhost:4000`, Mailpit
`http://localhost:8025`, Postgres `127.0.0.1:5433`. The seeded owner is `demo@relay.test`; follow
its magic link from Mailpit. `RELAY_DEV_SKIP_DNS=true` is a local SMTP/Mailpit-only convenience and
is ignored under SES—never rely on it in production.

### Required checks for normal code changes

```sh
pnpm typecheck
pnpm lint
pnpm test
```

For database/API/worker changes, start Postgres and run:

```sh
pnpm test:integration
```

For a local end-to-end email pipeline, with API and worker running:

```sh
pnpm smoke
```

`smoke` signs in, sends a campaign through Mailpit, validates DKIM, follows a tracked click, and
performs a one-click unsubscribe. Run it for send/tracking/unsubscribe changes. CI runs typecheck,
lint, unit tests, web production build, migrations/seed/integration tests, and every Docker target.

### Useful diagnostic locations

| Symptom | First places to inspect |
| --- | --- |
| API request rejected | route Zod schema, `auth.ts`, `rate-limit.ts`, `idempotency.ts`, API error body |
| Worker work not happening | `jobs` table / `/v1/system/queues` (staff), `jobs.ts`, worker logs, leases |
| Message skipped/deferred | `messages.decision`, `skip_reason`, profile explain route, `send.ts`, core `decide()` |
| Campaign stopped | campaign status/audience stats, segment version pinning, recipient batch statuses |
| Flow did not enter/progress | `flow_entry_rejections`, `flow_runs`, `flow_run_steps`, scheduler’s flow-timers task |
| Segment membership wrong | definition, core evaluator, SQL compiler, `dirty_profiles`, time-relative scheduler |
| Shopify data missing | `inbound_webhooks`, integration/backfill state, worker Shopify logs, reconciliation |
| User cannot see a brand | membership `brand_ids`, API key brand binding, `requireBrand()`, RLS context |

## 10. Configuration and deployment facts

`.env.example` is the complete documented development configuration. Relevant ownership:

- API: `DATABASE_URL_APP`, worker/system URL, signing/master/cookie secrets, public URLs, WebAuthn,
  staff emails, Shopify configuration, export directory, send-limit display.
- Worker: `DATABASE_URL_WORKER`, signing/master secrets, provider settings, quotas/concurrency,
  Shopify, feedback ID, export directory.
- Web: `API_URL`, baked into the Next rewrite at build time.
- MCP: transport/API URL and, in stdio mode only, its own API key.

Production requires HTTPS public URLs, `TRUST_PROXY=true`, SES, explicit platform/default/max daily
limits, verified domains/DKIM, secrets from a secret manager, and shared storage for `EXPORT_DIR`
across API + worker. See `docs/OPERATIONS.md` for exact requirements, deployment order, monitoring,
and incident expectations. The API and worker must have matching quota settings.

Docker Compose starts only Postgres/Mailpit by default. `docker compose --profile stack up -d --build`
also runs migrations/API/worker/web. The multi-stage `Dockerfile` targets are `migrate`, `api`,
`worker`, `web`, and `mcp`.

## 11. Working-tree discipline

This repository can legitimately be handed to you with uncommitted work. Before editing, run
`git status --short` and `git diff --stat`; treat every existing change as user work unless you can
prove it is yours. Do not reset, checkout, reformat broadly, regenerate lockfiles, or delete data
to obtain a clean tree. Scope your edits narrowly and report exactly what you changed and which
checks you actually ran.

When you finish a feature, leave the project more understandable: update the closest durable
contract (API/operations/architecture/this guide) when externally visible behaviour, a safety
invariant, or a developer workflow changed.

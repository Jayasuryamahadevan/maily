# Relay REST API v1 — contract

Base URL: `API_PUBLIC_URL` (dev `http://localhost:4000`). The web app proxies `/api/*` → API, so browsers are same-origin.
Machine-readable spec: `GET /openapi.json`.

## Conventions

- JSON in and out. Field names are **camelCase**.
- **Auth**
  - Browser: `relay_session` cookie (HttpOnly, SameSite=Lax). Every mutating request must send header `x-relay-csrf: <csrfToken>` (from `/v1/auth/whoami` or `/v1/auth/verify`).
  - Server/agent: `Authorization: Bearer rk_live_<id>_<secret>`. A key is bound to one brand and a scope list.
- **Tenancy:** brand-scoped routes are `/v1/brands/:brandId/...`. A principal may only reach brands it's a member of (or the key's brand).
- **Idempotency:** any authenticated POST may send `Idempotency-Key` (8–255 chars of `[A-Za-z0-9_-]`, e.g. a UUID). A replay returns the first response with header `Idempotent-Replayed: true`; the same key with a different body, or while the first request is still running, → 409. Successful responses and deterministic validation errors (400/422) are replayed; authorization, conflict, rate-limit, and 5xx responses release the key so the client can retry. Keys are per principal and kept 2 days.
- **Errors:** `{ "error": { "code": "invalid_request" | "not_found" | "forbidden" | "conflict" | "unauthorized" | "rate_limited" | "blocked" | "payload_too_large" | "unsupported_media_type", "message": "...", "details"?: any } }`. Every response carries an `x-request-id` (server-generated; quote it in support requests); a `500` also returns it as `error.requestId`.
- **Body size:** request bodies are limited to 1 MiB (`HTTP_BODY_LIMIT_BYTES`) except template create/update/render and event batches (4 MiB), and CSV upload and flow import (21 MiB). A larger body → `413 payload_too_large`.
- **Lists:** `{ "data": [...], "nextCursor": string | null }`, with query `?limit=50&cursor=...`.
- **Timestamps:** ISO-8601 UTC strings.
- **Rate limits:** 600 requests/min per principal by default. Each IP may make 30 failed bearer authentications per 5 minutes; after that, unknown or malformed keys get `429` (valid keys still work); public endpoints are limited per IP. A response includes `RateLimit-Limit`, `RateLimit-Remaining`, and `RateLimit-Reset`; a `429` also includes `Retry-After`. Stricter routes document their own cap.

## Auth

| Method | Path | Body | Result |
|---|---|---|---|
| POST | `/v1/auth/login` | `{ email }` | `202 { sent: true }` (magic link by email; in local development it is delivered to Mailpit). Besides the per-IP limit, each address receives at most 5 links per 15 minutes and 20 per day; over that limit the response is the same `202` but nothing is sent (no account enumeration). |
| POST | `/v1/auth/verify` | `{ token }` | `{ user, csrfToken, mfaRequired }` + cookie |
| POST | `/v1/auth/logout` | – | `{ ok: true }` |
| GET | `/v1/auth/whoami` | – | `Whoami` |
| POST | `/v1/auth/passkeys/register/options` | – | WebAuthn creation options |
| POST | `/v1/auth/passkeys/register/verify` | `{ response, name? }` | `{ ok: true }` |
| POST | `/v1/auth/passkeys/login/options` | `{ email? }` | WebAuthn request options + `challengeId` |
| POST | `/v1/auth/passkeys/login/verify` | `{ challengeId, response }` | `{ user, csrfToken }` + cookie |
| POST | `/v1/auth/mfa/totp/setup` | `{ currentCode? }` | `{ otpauthUrl, secret }`. When TOTP is already enabled, `currentCode` is required (403 `mfa_code_required` otherwise). The new secret stays pending, and the existing factor keeps protecting the account until `/enable` confirms it. |
| POST | `/v1/auth/mfa/totp/enable` | `{ code }` | `{ ok: true }` |
| POST | `/v1/auth/mfa/totp/disable` | `{ code }` | `{ ok: true }`: requires a current code; audited |
| POST | `/v1/auth/mfa/totp/verify` | `{ code }` | `{ ok: true }` (marks the session MFA-passed). Every TOTP code is single-use: a code (time step) already accepted by any TOTP endpoint is rejected as incorrect. |

```ts
type Whoami = {
  principal: { type: 'user'; userId: string } | { type: 'api_key'; keyId: string; brandId: string; scopes: string[]; isAgent: boolean };
  user?: { id: string; email: string; name: string | null; mfaEnabled: boolean; hasPasskey: boolean };
  csrfToken?: string;
  isStaff: boolean;
  orgs: { id: string; name: string; kind: 'agency' | 'brand'; role: Role;
          brands: { id: string; name: string; slug: string; sendStatus: SendStatus; reviewStatus: 'pending'|'approved'|'rejected' }[] }[];
};
type Role = 'owner' | 'admin' | 'marketer' | 'analyst' | 'viewer';
type SendStatus = 'active' | 'warming' | 'throttled' | 'paused' | 'under_review';
```

## Orgs, brands, members, keys

| Method | Path | Notes |
|---|---|---|
| POST | `/v1/orgs` | `{ name, kind }` → `Org`. Creator becomes owner. |
| GET | `/v1/orgs/:orgId/members` | `{ data: Member[] }` |
| POST | `/v1/orgs/:orgId/members` | `{ email, role, brandIds?: string[] \| null }` (null = all brands). See the member rules below. |
| DELETE | `/v1/orgs/:orgId/members/:userId` | same rules |
| POST | `/v1/orgs/:orgId/brands` | owner or unrestricted admin only. Body: `{ name, timezone?, currency?, postalAddress?, defaultFromName?, defaultFromEmail?, replyTo? }` → `Brand` |
| GET | `/v1/orgs/:orgId/portfolio?days=30` | `{ data: PortfolioRow[] }`: agency cross-client view |
| GET | `/v1/orgs/:orgId/billing` | per-brand usage + forecast |
| GET | `/v1/brands/:brandId` | `Brand` |
| PATCH | `/v1/brands/:brandId` | partial `Brand` (settings too) |
| POST | `/v1/brands/:brandId/review/request` | `{ website, businessDescription, listSources, expectedMonthlyVolume }` |
| POST | `/v1/admin/brands/:brandId/review` | staff only: `{ status: 'approved' \| 'rejected', notes }` |
| GET/POST | `/v1/brands/:brandId/api-keys` | POST `{ name, scopes, isAgent, expiresInDays? }` → `{ key: ApiKey, secret }` (secret shown once). Scopes can never exceed the creator's. An agent key can only create agent keys. |
| DELETE | `/v1/brands/:brandId/api-keys/:keyId` | revoke |

**Member rules** (enforced under a lock on the org row; every change and refusal is audited):
- Member management needs `admin` or `owner`. An admin restricted to some brands (`brandIds` set) may only grant brands it holds, may never grant all brands (`null`), and may not edit or remove members whose access goes beyond its own brands.
- Nobody can raise their own role or widen their own brand access.
- Only owners can add, change, or remove owners. Owners always have all brands, so sending `brandIds` for an owner returns 422.
- An organization always keeps at least one owner.

```ts
type Brand = { id; orgId; name; slug; timezone; currency; postalAddress; defaultFromName; defaultFromEmail; replyTo;
  reviewStatus; sendStatus; sendStatusReason; publicKey;
  settings: { quietHours: [number, number] | null; smartSendingHours: number;
              dailySendLimit?: number; // hard tenant ceiling; cannot exceed operator-configured maximum
              attribution: { touch: 'click' | 'click_or_human_open'; windowHours: number };
              doubleOptInDefault: boolean;
              storefrontHosts?: string[] // extra hostnames whose links browser events (/v1/track) may carry
            } ; createdAt };
type PortfolioRow = { brand: { id; name; slug; sendStatus; reviewStatus };
  sent: number; deliveredRate: number | null; hardBounceRate: number | null; complaintRate: number | null;
  humanClickRate: number | null; botClickShare: number | null; attributedRevenue: number; currency: string;
  billableProfilesThisMonth: number; alerts: { level: 'info' | 'warn' | 'critical'; message: string }[] };
```

## Profiles & events

| Method | Path | Notes |
|---|---|---|
| GET | `/v1/brands/:b/profiles?q=&limit=&cursor=` | search by email/name/external id |
| POST | `/v1/brands/:b/profiles` | upsert by `email` or `externalId`: `{ email?, externalId?, phone?, firstName?, lastName?, timezone?, country?, properties?, consent?: { state: 'subscribed' \| 'unsubscribed', source: string, ip?: string, evidence?: { method: 'double_opt_in' \| 'form_confirmation' \| 'preference_center' \| 'checkout_opt_in', capturedAt, reference } } }`. Re-subscribing an address that unsubscribed needs `evidence` (and the `deliverability:write` scope) with `capturedAt` after the unsubscribe. Otherwise the response is 422 `fresh_consent_required`, and the unsubscribe suppression stays. A complaint or erasure can never be lifted. |
| GET | `/v1/brands/:b/profiles/:id` | `Profile` (+ lists, segments, suppression) |
| PATCH | `/v1/brands/:b/profiles/:id` | partial |
| DELETE | `/v1/brands/:b/profiles/:id` | GDPR erasure (scope `data:erase`); keeps a suppression entry. The privacy request, its job, and the audit record are written in one transaction. A privacy request's `result` always includes `brandId` and `processed`. |
| GET | `/v1/brands/:b/profiles/:id/timeline?limit=` | events + messages, newest first |
| GET | `/v1/brands/:b/profiles/:id/explain` | **why** view: recent message decisions (all checks), flow runs and their step traces, flow entry rejections |
| POST | `/v1/brands/:b/profiles/:id/unsubscribe` | |
| POST | `/v1/brands/:b/profile-merges/:mergeId/revert` | undo a merge |
| POST | `/v1/brands/:b/events` | `{ profile: { email? , externalId?, id? }, metric, properties?, value?, occurredAt?, idempotencyKey? }` → `{ eventId, profileId, duplicate }` |
| POST | `/v1/brands/:b/events/batch` | `{ events: [...] }` (≤ 1000) |
| POST | `/v1/track` | public, browser, CORS `*` without credentials; accepts `application/json` or `text/plain` (for `sendBeacon`): `{ pk, metric, email?, anonymousId?, properties?, occurredAt? }`. 120/min per IP; cannot change consent or create a profile; Relay lifecycle metrics and order/revenue metrics (`Placed Order`, `Ordered Product`, `Refunded Order`, `Fulfilled Order`) are rejected; ≤ 50 properties / 8 KB; `occurredAt` ≤ 7 days old. **Links:** a URL-like property value (or any value under a key ending in `url`/`uri`/`href`/`link`) is kept only if it is a same-site path or an http(s) URL on one of the brand's hosts (connected Shopify shop domains, verified sending domains, the review website, `settings.storefrontHosts`). Anything else is dropped, listed in the stored event's `$stripped_urls`, and returned as `strippedProperties`. Client keys starting with `$` are dropped. Events without `email` → `202 { accepted: false, reason: 'no_identity' }`; an unknown or complained/erased address → `202 { accepted: false, reason: 'unknown_profile' }` (neither is stored). |

```ts
type Profile = { id; email; phone; externalId; firstName; lastName; timezone; country; properties: Record<string, unknown>;
  emailConsent: 'subscribed' | 'unsubscribed' | 'never_subscribed'; consentSource; consentAt; consentConfirmedAt;
  suppression: { reason: string; createdAt: string } | null; lists: { id; name }[]; segments: { id; name }[]; createdAt; updatedAt };
```

## Lists, imports, segments

| Method | Path | Notes |
|---|---|---|
| GET/POST | `/v1/brands/:b/lists` | POST `{ name, doubleOptIn? }` |
| GET/PATCH/DELETE | `/v1/brands/:b/lists/:id` | |
| POST | `/v1/brands/:b/lists/:id/members` | `{ profileIds: string[] }` |
| DELETE | `/v1/brands/:b/lists/:id/members/:profileId` | |
| POST | `/v1/brands/:b/profile-imports` | Creates a 24-hour staged CSV import: `{ listId?, consent?: { state: 'never_subscribed' } \| { state: 'subscribed', source, attested: true } }` → `ProfileImport` + `uploadPath`. Limited to 10/hour. |
| PUT | `/v1/brands/:b/profile-imports/:id/file` | Upload raw `text/csv` to the staged import. Maximum 20 MiB, 100,000 rows, and 64 columns. The accepted header set is `email`, `external_id`, `phone`, `first_name`, `last_name`, `timezone`, `country`, and `property.<name>`. Queues off-request processing. |
| GET | `/v1/brands/:b/profile-imports/:id` | Safe progress/status only; never returns the CSV source. |
| GET/POST | `/v1/brands/:b/segments` | POST `{ name, definition: SegmentGroup }` |
| GET/PATCH/DELETE | `/v1/brands/:b/segments/:id` | segment includes `memberCount, evalStatus, lastFullEvalAt, lastEvalMs, timeRelative`. Changing the definition of a segment that a live or paused flow uses (directly, through nested segments, or in any flow version) also needs `flows:activate`; the 403 lists those flows. A rename needs only `segments:write`. DELETE refuses a segment that any flow uses. |
| POST | `/v1/brands/:b/segments/preview` | `{ definition }` → `{ count, sample: Profile[] (≤10), ms }` |
| GET | `/v1/brands/:b/segments/:id/members?limit=&cursor=` | |

`SegmentGroup` is defined in `packages/core/src/segment.ts`. List and segment membership ids must be UUIDs (422 otherwise). Value grammar, identical in the in-memory and SQL evaluators: dates are ISO-8601 only, and a value without an offset is treated as UTC. Numbers use a strict decimal form (`NaN`, `Infinity`, hex and overflow never match). Objects and arrays satisfy `exists` but never compare. A segment whose evaluation fails is marked `evalStatus: 'error'` without blocking other segments.

An import row that would re-subscribe an address with an `unsubscribe` suppression is skipped and reported as a row error, because a CSV attestation is not fresh consent. An import defaults to `never_subscribed`; it cannot create marketable contacts unless an authorized caller explicitly records a consent-source attestation. Direct CSV subscription into a double-opt-in list is rejected. The raw source is cleared when processing completes, the CSV is malformed, or its retry budget is exhausted. `ProfileImport` includes `status`, row counters, `error`, and at most the first 100 row errors.

## Templates

| Method | Path | Notes |
|---|---|---|
| GET/POST | `/v1/brands/:b/templates` | POST `{ name, format: 'mjml' \| 'html', source, textSource? }` |
| GET/PATCH/DELETE | `/v1/brands/:b/templates/:id` | PATCH creates a new version |
| GET | `/v1/brands/:b/templates/:id/versions` | |
| POST | `/v1/brands/:b/templates/render` | `{ templateId? , format?, source?, profileId?, subject? }` → `{ html, text, subject, warnings: string[] }` (warnings: missing unsubscribe link, missing postal address, image-only, size > 102KB Gmail clipping, dark-mode risks) |

Template language: MJML or HTML with **Liquid** tags. Variables: `profile.*` (e.g. `{{ profile.first_name | default: "there" }}`), `brand.*`, `event.*` (flow trigger), `unsubscribe_url`, `preferences_url`, `view_in_browser_url`, `products` (recommendations).

## Campaigns

| Method | Path | Notes |
|---|---|---|
| GET/POST | `/v1/brands/:b/campaigns` | POST `{ name, templateId, topicId?, subject, preheader?, fromName?, fromEmail?, audience: { include: AudienceRef[], exclude: AudienceRef[] }, smartSendingHours?, holdoutPercent? }`. `topicId` defaults to the brand’s Marketing emails topic. |
| GET/PATCH/DELETE | `/v1/brands/:b/campaigns/:id` | only in `draft` |
| POST | `/v1/brands/:b/campaigns/:id/preflight` | → `{ audienceSize, suppressed, notSubscribed, estimatedSends, blocking: string[], warnings: string[], checks: Check[] }` |
| POST | `/v1/brands/:b/campaigns/:id/test-send` | `{ emails: string[] }` (≤ 5; only org members' addresses or verified test list) |
| POST | `/v1/brands/:b/campaigns/:id/schedule` | `{ sendAt?: string }`. Without `campaigns:send` scope → `pending_approval` |
| POST | `/v1/brands/:b/campaigns/:id/approve` | human with `campaigns:send`; → `scheduled` |
| POST | `/v1/brands/:b/campaigns/:id/pause` / `resume` / `cancel` | `pause` needs `campaigns:write` (a safety action agents may take); `resume` and `cancel` need `campaigns:send`. Pause and cancel take effect before the next message. |
| GET | `/v1/brands/:b/campaigns/:id/report` | `CampaignReport` |

```ts
type AudienceRef = { type: 'list' | 'segment'; id: string };
type CampaignReport = { recipients; sent; skipped: Record<SkipReason, number>; delivered; hardBounces; softBounces; complaints; unsubscribes;
  humanOpens; machineOpens; humanClicks; botClicks; uniqueHumanClickers; revenue; orders;
  holdout: { n; converted; } | null; lift: HoldoutLift | null; linkClicks: { url; humanClicks; botClicks }[] };
```

## Flows

| Method | Path | Notes |
|---|---|---|
| GET/POST | `/v1/brands/:b/flows` | POST `{ name, definition: FlowDefinition }` |
| GET/PATCH/DELETE | `/v1/brands/:b/flows/:id` | PATCH on a live or paused flow needs `flows:activate`, creates a new version, and pins the latest template versions at that moment; existing runs finish on their version. GET includes `templateContent: { flowVersion, pinned, stale, nodes: { nodeId, templateId, pinnedVersion, latestVersion, stale }[] }` |
| POST | `/v1/brands/:b/flows/validate` | `{ definition }` → `{ valid, errors }` |
| POST | `/v1/brands/:b/flows/:id/activate` / `pause` | activate or resume needs `flows:activate`; pause needs `flows:write`. Activating pins each send node to the template version current at that moment. |
| POST | `/v1/brands/:b/flows/:id/refresh-content` | `flows:activate`; live or paused flows only (422 otherwise). If any pinned template is stale, creates a new flow version pinned to the latest templates; runs in progress keep their content. Audited as `flow.content_refreshed`. Returns the flow plus `{ refreshed, changes: { nodeId, from, to }[], templateContent }` |
| POST | `/v1/brands/:b/flows/:id/simulate` | `{ profileId, triggerEvent? }` → dry-run trace, no sends |
| GET | `/v1/brands/:b/flows/:id/runs?profileId=&status=` | |
| GET | `/v1/brands/:b/flow-runs/:runId` | run + step trace + messages |
| GET | `/v1/brands/:b/flows/:id/report?days=` | per-node sends/skips (by reason)/clicks/revenue + holdout lift |
| GET | `/v1/brands/:b/flows/:id/export` | portable JSON `{ relayFlow: 1, name, definition, templates: [...] }` |
| POST | `/v1/brands/:b/flows/import` | the export format → new draft flow (+ templates) |
| GET | `/v1/brands/:b/flow-library` | built-in templates: welcome series, abandoned cart, browse abandonment, post-purchase, win-back, sunset. Each item is in the export format (POST it to `/flows/import`) plus `requires` notes |

`FlowDefinition` is defined in `packages/core/src/flow.ts`. **Template pinning:** live flows send the template versions pinned on their flow version, so editing a template (`templates:write`) does not change live mail until someone with `flows:activate` adopts it via `refresh-content`, re-activation, or a new version. A `send_email` node may include an optional `topicId`; when omitted, Relay assigns the brand’s active default marketing topic. Recipient topic choices are checked at send time and appear in the decision evidence.

## Deliverability & compliance

| Method | Path | Notes |
|---|---|---|
| GET | `/v1/brands/:b/deliverability?days=30` | `{ sendStatus, sendStatusReason, breaker: BreakerVerdict, warmup: { day, dailyCap, sentToday } \| null, daily: DeliverabilityDay[], byProvider: {...}, enforcement: EnforcementAction[] }` |
| POST | `/v1/brands/:b/deliverability/resume` | admin: `{ reason }` (human override, audited) |
| GET/POST | `/v1/brands/:b/domains` | POST `{ domain }` → domain + `dnsRecords: { type, host, value, purpose }[]` |
| POST | `/v1/brands/:b/domains/:id/verify` | runs DNS checks → `{ status, checks }` (30/hour) |
| DELETE | `/v1/brands/:b/domains/:id` | remove a sending domain |
| GET/POST | `/v1/brands/:b/suppressions` | POST `{ email, reason: 'manual' }` |
| DELETE | `/v1/brands/:b/suppressions/:email` | only `manual`; unsubscribe/complaint removal needs fresh consent |
| GET | `/v1/brands/:b/subscription-topics` | Active/archived recipient preference topics (campaign-read access) |
| POST | `/v1/brands/:b/subscription-topics` | admin/owner: `{ name, description?, defaultSubscribed? }` |
| PATCH | `/v1/brands/:b/subscription-topics/:id` | admin/owner: rename, change default, or archive an unused topic |

## Forms (public signup with bot defense)

| Method | Path | Notes |
|---|---|---|
| GET/POST | `/v1/brands/:b/forms` | POST `{ name, listId?, doubleOptIn?, fields?, successMessage?, consentText? }` |
| GET/PATCH/DELETE | `/v1/brands/:b/forms/:id` | |
| GET | `/v1/forms/:id/embed.js` | public embeddable script |
| GET | `/v1/forms/:id/token` | public: `{ token }` (signed issue time; submit must be ≥ 3 s later and ≤ 2 h) |
| POST | `/v1/forms/:id/submit` | public: `{ email, token, website: '' (honeypot), fields? }` |
| GET | `/v1/confirm/:token` | double opt-in page with a "Yes, subscribe me" button |
| POST | `/v1/confirm/:token` | confirms the subscription. Confirmation is a POST, never a GET, so corporate link scanners that open every URL cannot manufacture consent |

## Reports, billing, exports, audit

| Method | Path | Notes |
|---|---|---|
| GET | `/v1/brands/:b/reports/overview?days=30` | totals + daily series |
| GET | `/v1/brands/:b/reports/attribution?days=30` | revenue under several models side by side (human-click 1d/3d/5d, click-or-human-open 5d, raw-open 5d as "industry default" comparison) + Shopify order truth |
| GET | `/v1/brands/:b/operations/brief` | read-only cross-functional readiness for audience, content/sender, campaigns, flows, deliverability, commerce and measurement. Requires `reports:read`, `campaigns:read`, `flows:read`, `deliverability:read`, and `settings:read`; it never authorizes a send or replaces campaign preflight. |
| GET | `/v1/brands/:b/billing/usage` | `{ period, messagedProfiles, forecast }` |
| POST | `/v1/brands/:b/exports` | `{ kind: 'profiles' \| 'messages' \| 'events' \| 'full' }` → `Export` |
| GET | `/v1/brands/:b/exports` | recent exports for the brand |
| GET | `/v1/brands/:b/exports/:id` / `/download` | status `pending \| running \| ready \| failed`; download streams CSV / NDJSON as an attachment. At most 3 pending exports per brand (429 `too_many_exports`). Files hold personal data: a ready export has `expiresAt` (7 days) after which its file is deleted, and a brand-wide export is withdrawn at once when a person in it is erased (`error` says which). |
| GET | `/v1/brands/:b/audit?limit=&cursor=` | |

## Revenue opportunities

Evidence-backed opportunities computed from the brand's own data by the worker (job `opportunities.compute`, refreshed daily and on demand) and stored as snapshots of aggregates only. Rules: `packages/core/src/opportunities.ts`; facts: `packages/db/src/opportunities.ts`.

Every money figure says what it is: `valueAtStake` is a fact (e.g. summed value of abandoned checkouts from reachable subscribers); `estimate` is a **planning scenario** (a declared rate from `scenarios` × facts, with its `formula`, over the same 30-day window) and is never present once a live flow covers the opportunity; `realized` is revenue attributed to the covering live flows in the window. "Reachable" means subscribed, with an email address, not merged and not suppressed. Opportunities: `tracking_gap`, `abandoned_checkout`, `browse_abandonment`, `welcome`, `post_purchase`, `win_back`, `dormant_subscribers`, `unengaged_subscribers`; state `open | covered | insufficient_data` (cohort below 20, or an immaterial share). Coverage is judged from live flows' triggers and first-email timing.

| Method | Path | Notes |
|---|---|---|
| GET | `/v1/brands/:b/opportunities` | `{ status: 'ready' \| 'computing' \| 'empty', computedAt, stale, refreshing, scenarios[], report: { windowDays, currency, totals: { openEstimate, realized, open, covered, dismissed }, opportunities[] } \| null }`. Each opportunity: `{ key, category: 'revenue' \| 'retention' \| 'risk' \| 'data', state, title, summary, evidence[{ label, value, unit }], valueAtStake, estimate, realized, coveredBy[{ id, name }], action: { kind: 'install_flow' \| 'create_campaign' \| 'open_integrations', label, href, libraryId? } \| null, dismissal }`. Requires `reports:read` and `flows:read`. |
| POST | `/v1/brands/:b/opportunities/refresh` | `202 { queued, alreadyQueued }`: enqueues a recompute (deduplicated per brand; 6/hour). Same scopes as GET. |
| GET | `/v1/brands/:b/opportunities/history?days=90` | `{ days, data: [{ day, computedAt, totals, byKey: { [key]: { state, estimate, realized, valueAtStake } } }] }`, one point per day (7–180 days). |
| POST | `/v1/brands/:b/opportunities/:key/dismiss` | `{ reason: 'not_relevant' \| 'handled_elsewhere' \| 'later', note?, days? }` (`days` 1–180, default 30, snoozes `later`). Hides advice only; audited (`opportunity.dismissed`). `campaigns:write`. Unknown key → 404. |
| DELETE | `/v1/brands/:b/opportunities/:key/dismiss` | `{ key, restored }`; audited (`opportunity.restored`). |
| GET | `/v1/orgs/:orgId/opportunities` | Session only. `{ data: [{ brand, currency, computedAt, openEstimate, realized, open, covered, top[≤3] }] }` for the brands you can see, largest open planning total first. |

Acting on an opportunity is ordinary drafting: `install_flow` imports the named `/flow-library` item through `/flows/import` as a draft, which a human with `flows:activate` must activate.

## Integrations

| Method | Path | Notes |
|---|---|---|
| GET | `/v1/brands/:b/integrations` | Shopify rows include durable `health` evidence: connection, historical sync and successful reconciliation. Webhook silence alone never marks a quiet store unhealthy. |
| GET | `/v1/integrations/shopify/install?brandId=&shop=` | redirects to Shopify OAuth |
| GET | `/v1/integrations/shopify/callback` | OAuth callback; redirects to `/b/:brandId/integrations?connected=shopify` or `?error=<code>` |
| DELETE | `/v1/brands/:b/integrations/shopify` | disconnect (clears the token; webhooks for the shop are then ignored) |
| POST | `/v1/brands/:b/integrations/shopify/backfill` | re-run the historical backfill (202) |
| POST | `/v1/brands/:b/integrations/shopify/reconcile` | signed-in human-only incremental check of recent Shopify orders (202 `{ status: 'queued' \| 'already_queued' }`). Requires a completed historical backfill; it shares the scheduler dedupe key and may process eligible events from the last three days. |
| POST | `/webhooks/shopify` | HMAC-verified; includes mandatory compliance topics. `X-Shopify-Triggered-At` is required and must be within 72 h (5 min future skew), otherwise 400 `stale_webhook`. A shop domain in the signed body must match the header. Replays are deduplicated both by webhook id and by topic plus a hash of the signed body. Compliance requests (`customers/redact` etc.) create one privacy request for each brand that ever held the shop. |
| POST | `/webhooks/ses` | SNS-signed SES feedback (bounces, complaints, deliveries). Only topics listed in `SES_SNS_TOPIC_ARNS` are accepted (required in production); `SubscriptionConfirmation` is confirmed automatically for an allowed topic. Messages older than 2 h or more than 5 min in the future are rejected (`stale_message`). |

## Public tracking (no auth, signed tokens)

| Method | Path |
|---|---|
| GET | `/t/o/:token.gif`: open pixel |
| GET | `/t/c/:token`: click redirect (bot-classified) |
| GET | `/u/:token`: unsubscribe/preferences page |
| POST | `/u/:token`: RFC 8058 one-click unsubscribe (`List-Unsubscribe=One-Click`) |
| GET/POST | `/p/:token`: signed recipient preference centre; GET is display-only and POST updates topic choices (token-authorized, so no CSRF header is needed) |

- The GET unsubscribe page never unsubscribes by itself (scanners prefetch links); it shows a one-button form. Any POST with a valid token unsubscribes and suppresses immediately and idempotently, with or without cookies.
- Topic preferences are checked immediately before a marketing provider hand-off. A topic opt-out records `topic_unsubscribed`; it never overrides a global unsubscribe, complaint, bounce, erasure, or manual suppression.
- The open pixel always returns a GIF; an invalid click token returns 404 and never redirects. Clicks redirect only to the `http(s)` URL signed into the token.
- Opens and clicks are classified at ingest (Apple MPP, security scanners, honeypot links, sub-second bursts) and excluded from engagement and attribution by default.
- Webhook bodies are verified against the exact raw bytes before anything is stored; stored rows are processed by the worker, and redeliveries are no-ops.

## System

`GET /healthz`, `GET /readyz`, `GET /v1/system/queues` (staff), `GET /openapi.json`.

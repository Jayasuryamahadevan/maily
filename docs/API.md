# Relay REST API v1 — contract

Base URL: `API_PUBLIC_URL` (dev `http://localhost:4000`). The web app proxies `/api/*` → API, so browsers are same-origin.
Machine-readable spec: `GET /openapi.json`.

## Conventions

- JSON in and out. Field names are **camelCase**.
- **Auth**
  - Browser: `relay_session` cookie (HttpOnly, SameSite=Lax). Every mutating request must send header `x-relay-csrf: <csrfToken>` (from `/v1/auth/whoami` or `/v1/auth/verify`).
  - Server/agent: `Authorization: Bearer rk_live_<id>_<secret>`. A key is bound to one brand and a scope list.
- **Tenancy:** brand-scoped routes are `/v1/brands/:brandId/...`. A principal may only reach brands it's a member of (or the key's brand).
- **Idempotency:** any POST may send `Idempotency-Key: <uuid>`. A replay returns the first response; the same key with a different body → 409.
- **Errors:** `{ "error": { "code": "invalid_request" | "not_found" | "forbidden" | "conflict" | "unauthorized" | "rate_limited" | "blocked", "message": "...", "details"?: any } }`
- **Lists:** `{ "data": [...], "nextCursor": string | null }`, with query `?limit=50&cursor=...`.
- **Timestamps:** ISO-8601 UTC strings.
- **Rate limits:** 600 requests/min per principal by default; public endpoints are limited per IP. A response includes `RateLimit-Limit`, `RateLimit-Remaining`, and `RateLimit-Reset`; a `429` also includes `Retry-After`. Stricter routes document their own cap.

## Auth

| Method | Path | Body | Result |
|---|---|---|---|
| POST | `/v1/auth/login` | `{ email }` | `202 { sent: true }` (magic link by email; dev: link logged by the API and sent to Mailpit) |
| POST | `/v1/auth/verify` | `{ token }` | `{ user, csrfToken, mfaRequired }` + cookie |
| POST | `/v1/auth/logout` | – | `{ ok: true }` |
| GET | `/v1/auth/whoami` | – | `Whoami` |
| POST | `/v1/auth/passkeys/register/options` | – | WebAuthn creation options |
| POST | `/v1/auth/passkeys/register/verify` | `{ response, name? }` | `{ ok: true }` |
| POST | `/v1/auth/passkeys/login/options` | `{ email? }` | WebAuthn request options + `challengeId` |
| POST | `/v1/auth/passkeys/login/verify` | `{ challengeId, response }` | `{ user, csrfToken }` + cookie |
| POST | `/v1/auth/mfa/totp/setup` | – | `{ otpauthUrl, secret }` |
| POST | `/v1/auth/mfa/totp/enable` | `{ code }` | `{ ok: true }` |
| POST | `/v1/auth/mfa/totp/verify` | `{ code }` | `{ ok: true }` (marks the session MFA-passed) |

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
| POST | `/v1/orgs/:orgId/members` | `{ email, role, brandIds?: string[] \| null }` (null = all brands) |
| DELETE | `/v1/orgs/:orgId/members/:userId` | |
| POST | `/v1/orgs/:orgId/brands` | `{ name, timezone?, currency?, postalAddress?, defaultFromName?, defaultFromEmail?, replyTo? }` → `Brand` |
| GET | `/v1/orgs/:orgId/portfolio?days=30` | `{ data: PortfolioRow[] }`: agency cross-client view |
| GET | `/v1/orgs/:orgId/billing` | per-brand usage + forecast |
| GET | `/v1/brands/:brandId` | `Brand` |
| PATCH | `/v1/brands/:brandId` | partial `Brand` (settings too) |
| POST | `/v1/brands/:brandId/review/request` | `{ website, businessDescription, listSources, expectedMonthlyVolume }` |
| POST | `/v1/admin/brands/:brandId/review` | staff only: `{ status: 'approved' \| 'rejected', notes }` |
| GET/POST | `/v1/brands/:brandId/api-keys` | POST `{ name, scopes, isAgent, expiresInDays? }` → `{ key: ApiKey, secret }` (secret shown once) |
| DELETE | `/v1/brands/:brandId/api-keys/:keyId` | revoke |

```ts
type Brand = { id; orgId; name; slug; timezone; currency; postalAddress; defaultFromName; defaultFromEmail; replyTo;
  reviewStatus; sendStatus; sendStatusReason; publicKey;
  settings: { quietHours: [number, number] | null; smartSendingHours: number;
              dailySendLimit?: number; // hard tenant ceiling; cannot exceed operator-configured maximum
              attribution: { touch: 'click' | 'click_or_human_open'; windowHours: number };
              doubleOptInDefault: boolean } ; createdAt };
type PortfolioRow = { brand: { id; name; slug; sendStatus; reviewStatus };
  sent: number; deliveredRate: number | null; hardBounceRate: number | null; complaintRate: number | null;
  humanClickRate: number | null; botClickShare: number | null; attributedRevenue: number; currency: string;
  billableProfilesThisMonth: number; alerts: { level: 'info' | 'warn' | 'critical'; message: string }[] };
```

## Profiles & events

| Method | Path | Notes |
|---|---|---|
| GET | `/v1/brands/:b/profiles?q=&limit=&cursor=` | search by email/name/external id |
| POST | `/v1/brands/:b/profiles` | upsert by `email` or `externalId`: `{ email?, externalId?, phone?, firstName?, lastName?, timezone?, country?, properties?, consent?: { state: 'subscribed' \| 'unsubscribed', source: string, ip?: string } }` |
| GET | `/v1/brands/:b/profiles/:id` | `Profile` (+ lists, segments, suppression) |
| PATCH | `/v1/brands/:b/profiles/:id` | partial |
| DELETE | `/v1/brands/:b/profiles/:id` | GDPR erasure (scope `data:erase`); keeps a suppression entry |
| GET | `/v1/brands/:b/profiles/:id/timeline?limit=` | events + messages, newest first |
| GET | `/v1/brands/:b/profiles/:id/explain` | **why** view: recent message decisions (all checks), flow runs and their step traces, flow entry rejections |
| POST | `/v1/brands/:b/profiles/:id/unsubscribe` | |
| POST | `/v1/brands/:b/profile-merges/:mergeId/revert` | undo a merge |
| POST | `/v1/brands/:b/events` | `{ profile: { email? , externalId?, id? }, metric, properties?, value?, occurredAt?, idempotencyKey? }` → `{ eventId, profileId, duplicate }` |
| POST | `/v1/brands/:b/events/batch` | `{ events: [...] }` (≤ 1000) |
| POST | `/v1/track` | public, browser: `{ pk, metric, email?, anonymousId?, properties?, occurredAt? }` (rate-limited; cannot change consent) |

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
| GET/PATCH/DELETE | `/v1/brands/:b/segments/:id` | segment includes `memberCount, evalStatus, lastFullEvalAt, lastEvalMs, timeRelative` |
| POST | `/v1/brands/:b/segments/preview` | `{ definition }` → `{ count, sample: Profile[] (≤10), ms }` |
| GET | `/v1/brands/:b/segments/:id/members?limit=&cursor=` | |

`SegmentGroup` is defined in `packages/core/src/segment.ts`.

An import defaults to `never_subscribed`; it cannot create marketable contacts unless an authorized caller explicitly records a consent-source attestation. Direct CSV subscription into a double-opt-in list is rejected. The raw source is cleared when processing completes, the CSV is malformed, or its retry budget is exhausted. `ProfileImport` includes `status`, row counters, `error`, and at most the first 100 row errors.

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
| GET/POST | `/v1/brands/:b/campaigns` | POST `{ name, templateId, subject, preheader?, fromName?, fromEmail?, audience: { include: AudienceRef[], exclude: AudienceRef[] }, smartSendingHours?, holdoutPercent? }` |
| GET/PATCH/DELETE | `/v1/brands/:b/campaigns/:id` | only in `draft` |
| POST | `/v1/brands/:b/campaigns/:id/preflight` | → `{ audienceSize, suppressed, notSubscribed, estimatedSends, blocking: string[], warnings: string[], checks: Check[] }` |
| POST | `/v1/brands/:b/campaigns/:id/test-send` | `{ emails: string[] }` (≤ 5; only org members' addresses or verified test list) |
| POST | `/v1/brands/:b/campaigns/:id/schedule` | `{ sendAt?: string }`. Without `campaigns:send` scope → `pending_approval` |
| POST | `/v1/brands/:b/campaigns/:id/approve` | human with `campaigns:send`; → `scheduled` |
| POST | `/v1/brands/:b/campaigns/:id/pause` / `resume` / `cancel` | |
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
| GET/PATCH/DELETE | `/v1/brands/:b/flows/:id` | PATCH on a live flow creates a new version; existing runs finish on their version |
| POST | `/v1/brands/:b/flows/validate` | `{ definition }` → `{ valid, errors }` |
| POST | `/v1/brands/:b/flows/:id/activate` / `pause` | activate needs `flows:activate` |
| POST | `/v1/brands/:b/flows/:id/simulate` | `{ profileId, triggerEvent? }` → dry-run trace, no sends |
| GET | `/v1/brands/:b/flows/:id/runs?profileId=&status=` | |
| GET | `/v1/brands/:b/flow-runs/:runId` | run + step trace + messages |
| GET | `/v1/brands/:b/flows/:id/report?days=` | per-node sends/skips (by reason)/clicks/revenue + holdout lift |
| GET | `/v1/brands/:b/flows/:id/export` | portable JSON `{ relayFlow: 1, name, definition, templates: [...] }` |
| POST | `/v1/brands/:b/flows/import` | the export format → new draft flow (+ templates) |
| GET | `/v1/brands/:b/flow-library` | built-in templates: welcome series, abandoned cart, browse abandonment, post-purchase, win-back, sunset |

`FlowDefinition` is defined in `packages/core/src/flow.ts`.

## Deliverability & compliance

| Method | Path | Notes |
|---|---|---|
| GET | `/v1/brands/:b/deliverability?days=30` | `{ sendStatus, sendStatusReason, breaker: BreakerVerdict, warmup: { day, dailyCap, sentToday } \| null, daily: DeliverabilityDay[], byProvider: {...}, enforcement: EnforcementAction[] }` |
| POST | `/v1/brands/:b/deliverability/resume` | admin: `{ reason }` (human override, audited) |
| GET/POST | `/v1/brands/:b/domains` | POST `{ domain }` → domain + `dnsRecords: { type, host, value, purpose }[]` |
| POST | `/v1/brands/:b/domains/:id/verify` | runs DNS checks → `{ status, checks }` |
| GET/POST | `/v1/brands/:b/suppressions` | POST `{ email, reason: 'manual' }` |
| DELETE | `/v1/brands/:b/suppressions/:email` | only `manual`; unsubscribe/complaint removal needs fresh consent |

## Forms (public signup with bot defense)

| Method | Path | Notes |
|---|---|---|
| GET/POST | `/v1/brands/:b/forms` | POST `{ name, listId?, doubleOptIn?, fields?, successMessage?, consentText? }` |
| GET/PATCH/DELETE | `/v1/brands/:b/forms/:id` | |
| GET | `/v1/forms/:id/embed.js` | public embeddable script |
| GET | `/v1/forms/:id/token` | public: `{ token }` (signed issue time; submit must be ≥ 3 s later and ≤ 2 h) |
| POST | `/v1/forms/:id/submit` | public: `{ email, token, website: '' (honeypot), fields? }` |
| GET | `/v1/confirm/:token` | double opt-in confirmation page |

## Reports, billing, exports, audit

| Method | Path | Notes |
|---|---|---|
| GET | `/v1/brands/:b/reports/overview?days=30` | totals + daily series |
| GET | `/v1/brands/:b/reports/attribution?days=30` | revenue under several models side by side (human-click 1d/3d/5d, click-or-human-open 5d, raw-open 5d as "industry default" comparison) + Shopify order truth |
| GET | `/v1/brands/:b/billing/usage` | `{ period, messagedProfiles, forecast }` |
| POST | `/v1/brands/:b/exports` | `{ kind: 'profiles' \| 'messages' \| 'events' \| 'full' }` → `Export` |
| GET | `/v1/brands/:b/exports/:id` / `/download` | |
| GET | `/v1/brands/:b/audit?limit=&cursor=` | |

## Integrations

| Method | Path | Notes |
|---|---|---|
| GET | `/v1/brands/:b/integrations` | |
| GET | `/v1/integrations/shopify/install?brandId=&shop=` | redirects to Shopify OAuth |
| GET | `/v1/integrations/shopify/callback` | OAuth callback |
| POST | `/webhooks/shopify` | HMAC-verified; includes mandatory compliance topics |
| POST | `/webhooks/ses` | SNS-signed SES feedback (bounces, complaints, deliveries) |

## Public tracking (no auth, signed tokens)

| Method | Path |
|---|---|
| GET | `/t/o/:token.gif`: open pixel |
| GET | `/t/c/:token`: click redirect (bot-classified) |
| GET | `/u/:token`: unsubscribe/preferences page |
| POST | `/u/:token`: RFC 8058 one-click unsubscribe (`List-Unsubscribe=One-Click`) |

## System

`GET /healthz`, `GET /readyz`, `GET /v1/system/queues` (staff), `GET /openapi.json`.

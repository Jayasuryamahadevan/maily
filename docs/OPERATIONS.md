# Production operations

Relay is safe to deploy only after this checklist is complete. The application deliberately fails
fast when a production-only safety setting is missing; do not weaken those checks for convenience.

## Required environment

The API requires `DATABASE_URL_APP`, `DATABASE_URL_WORKER`, `RELAY_MASTER_KEY`,
`RELAY_SIGNING_KEY`, `SESSION_COOKIE_SECRET`, HTTPS `API_PUBLIC_URL`, `WEB_PUBLIC_URL`, and
`TRACKING_PUBLIC_URL`, plus `TRUST_PROXY=true`. Inject secrets from the deployment platform's
secret manager; never put them in a compose file or source control.

The worker requires the worker database URL and both Relay keys, `MAIL_PROVIDER=ses`, `AWS_REGION`,
and all three explicit ceilings:

| Variable | Meaning |
| --- | --- |
| `RELAY_PLATFORM_DAILY_SEND_LIMIT` | Never exceed the provider-approved platform quota. |
| `RELAY_DEFAULT_BRAND_DAILY_SEND_LIMIT` | Default hard tenant ceiling. |
| `RELAY_MAX_BRAND_DAILY_SEND_LIMIT` | Maximum an administrator can configure for one brand. |
| `RELAY_THROTTLE_RECOVERY_COOLDOWN_HOURS` | Minimum healthy period before an auto-throttle can recover; defaults to 24. |

Set the platform ceiling below the SES account daily quota, leaving headroom for Relay's own mail.
The database atomically reserves a brand and platform slot immediately before provider hand-off.

The API reads the same three ceilings so campaign preflight and the Deliverability page show the
caps the worker enforces; give both processes identical values.

Also required or strongly recommended:

| Variable | Why |
| --- | --- |
| `SES_SNS_TOPIC_ARNS` | Comma-separated SNS topics allowed to post to `/webhooks/ses`. In production every SES notification is refused while this is unset, because a valid SNS signature only proves the message came from AWS, not from your topic. |
| `SHOPIFY_API_KEY`, `SHOPIFY_API_SECRET` | Shopify OAuth and webhook HMAC. Whitelist `${WEB_PUBLIC_URL}/api/v1/integrations/shopify/callback` in the Shopify app; the web proxy preserves the signed-in installer's session before forwarding the callback to the API. Without them the Integrations page reports that Shopify is not configured. |
| `EXPORT_DIR` | Must be the **same shared storage** for API and worker: the worker writes export files and the API streams them. Relative paths resolve against the repository root. |
| `PLATFORM_FROM_EMAIL` | Sender of login links, alerts and double opt-in confirmations; must be on a domain verified in SES. |
| `RELAY_STAFF_EMAILS` | Staff who may approve brand reviews (`POST /v1/admin/brands/:id/review`). A new brand cannot send until approved. |

Never set `RELAY_DEV_SKIP_DNS` in production (it is ignored with SES, but it has no place there).

Per-IP rate limits, form bot defence and recorded consent IPs depend on the client address. Set
`TRUST_PROXY=true` only behind a proxy that overwrites `X-Forwarded-For`, and make sure the web
tier's `/api` proxy forwards it.

## Deployment order

1. Run `pnpm install --frozen-lockfile`, `pnpm typecheck`, `pnpm test`, and `pnpm build`.
2. Back up the managed Postgres instance and verify a restore in an isolated project.
3. Run migrations using the owner-only credential: `pnpm --filter @relay/db migrate`.
4. Deploy API and worker separately. Start at least two worker replicas only after checking the
   provider quota, connection-pool limits, and queue depth.
5. Put API, web, tracking, and MCP behind TLS. Keep Postgres and workers private. MCP HTTP is
   stateless by default; do not enable stateful MCP sessions without sticky routing.
6. Send a seed test message through SES and verify delivery, feedback webhooks, unsubscribe, and
   a CSV import in the production environment before accepting customer traffic. `pnpm smoke`
   automates the same path against a local stack (it reads mail from Mailpit); run it before every
   release.

Images: `docker build --target migrate|api|worker|web|mcp .` (the web target takes
`--build-arg API_URL=<internal API origin>`, which Next.js bakes into its `/api` rewrite). Run the
`migrate` image to completion before rolling out API and worker.

## Sending semantics operators must know

- **Ambiguous sends are never retried.** A message whose `error` starts with `ambiguous:` may have
  been delivered: the provider connection timed out or reset after hand-off, SES returned a 5xx or
  no MessageId, or a worker died mid-send. Relay records it as failed, keeps its daily-capacity slot
  reserved, and never resends it. Only definite rejections (an SMTP 4xx/5xx reply, SES 4xx/throttling,
  or a connection that never opened) release capacity and requeue.
- AWS SDK retries are disabled for SES sends (`maxAttempts: 1`, 30 s request timeout) for the same
  reason. SMTP uses 30 s connect/greeting timeouts and a 120 s socket timeout.
- Under SES, the envelope sender (MAIL FROM) is the custom MAIL FROM domain configured on the SES
  identity (`return_path_domain`); feedback is correlated by the `relay_message_id` message tag. The
  VERP `bounce+<id>@` Return-Path is only used with SMTP.
- A sent message's accounting (daily rollup, billing meter, Received Email event) completes exactly
  once. Rows left with `accounting_pending=true` by a database fault are swept by the
  `message-accounting` scheduler task (`message.accounting` jobs, maintenance lane).
- Job leases are renewed every 40 s while a handler runs. A worker that loses its lease stops its
  batch and cannot mark the re-claimed job done or failed. Campaign messages delayed by quiet hours
  or capacity are retried through one deduplicated `campaign.retry_deferred` job per campaign (bulk
  lane), never inline in every replica.
- `inbound_webhooks.error` may hold an explanatory note on `processed` rows (for example, SES
  feedback for an unknown message id).

## Shopify data semantics

- Backfill and reconcile emit the same order events as webhooks (`Placed Order`, `Ordered Product`
  per line item, `Fulfilled Order`, `Refunded Order`) under fixed per-order keys, so every path
  deduplicates. Backfilled events, and any order event older than 3 days, never enter, exit, or resume
  flows; segments and attribution still see them.
- `orders.refunded` is derived from the `order_refunds` ledger (one row per Shopify refund id), in
  shop currency only. A refund known only in the customer's currency is stored with that currency
  but not summed.
- Compliance webhooks (`customers/redact`, `customers/data_request`) create one privacy request
  for each brand that ever held the shop (`shopify_shop_brands` history), including after reconnection
  to another brand or `shop/redact`. `shop/redact` deletes only that shop's orders, refunds, products,
  and integration.
- Migration 0019 changes Ordered Product event keys from `li:<n>` to `line:<lineItemId>`. On a
  database that already holds Shopify events, the next reconcile ingests each recent Ordered Product
  event once more under the new key. Before deploying to such a database, delete or rekey the old
  `li:` rows in `event_dedupe`/`events`.
- Migration 0017 pins every non-draft flow version to its current template versions, so deploying
  it changes nobody's mail.

## Abuse and replay limits

- Webhook freshness checks need accurate server clocks (NTP): SNS messages older than 2 h and
  Shopify webhooks whose `X-Shopify-Triggered-At` is older than 72 h are rejected.
- Magic links: at most 5 per address per 15 minutes and 20 per day, besides the per-IP limit.
- Failed bearer authentication: 30 per 5 minutes per IP, then `429` for unknown or malformed keys.

## Monitoring and response

Probe `/healthz` for liveness and `/readyz` for database readiness. Alert on non-2xx readiness,
worker restarts, queue `dead` jobs, `ambiguous:` send failures, segments in `eval_status='error'`, queue age, database connection exhaustion, SES complaint/bounce
events, and a brand transition to `throttled` or `paused`. Centralize the structured Pino logs and
retain audit/enforcement records according to the signed DPA and retention policy.

Run a quarterly restore drill. A backup that has not been restored is not a recovery plan.

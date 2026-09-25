# Relay Shopify app

Shopify CLI config for the Relay public app, plus the `relay-pixel` web pixel extension.
The runtime integration logic (OAuth, webhooks, GraphQL, bulk backfill, mappers) is in
`packages/shopify`. The HTTP endpoints are in `apps/api`.

## Layout

```
shopify.app.toml                     app config: scopes, redirect URLs, compliance webhooks
extensions/relay-pixel/
  shopify.extension.toml             web pixel config: strict sandbox, consent purposes, settings
  src/index.ts                       subscribes to storefront events → POST {endpoint}/v1/track
```

## Setup

This directory has no `package.json` yet, so it does not change the pnpm workspace install.
Before you use the CLI, add one that depends on `@shopify/cli`. Give the extension its own
`package.json` that depends on `@shopify/web-pixels-extension`.

1. In the Partner Dashboard, create the app. Put its client ID in `client_id` and replace
   the `*.relay.example` URLs.
2. `shopify app config link`, then `shopify app dev` (development store + tunnel).
   `automatically_update_urls_on_dev = false` stops the CLI from rewriting our URLs,
   because the backend runs separately (`apps/api`).
3. `shopify app deploy` publishes the config and the pixel extension.
4. After OAuth, the API must:
   - call `registerWebhooks(client, "https://<API>/webhooks/shopify")`;
   - activate the pixel for the shop with the `webPixelCreate` mutation, with
     `settings: {"publicKey":"pk_...","endpoint":"https://<API>"}`;
   - start the backfill with `startBulkQuery(client, BACKFILL_QUERIES.customers)` (and orders, products).

## App Store requirements we design for

- **GraphQL Admin API only.** New public apps may not use REST Admin. Webhook payloads are
  still REST-shaped (snake_case), so the mappers accept both shapes.
- **Session tokens.** The embedded admin UI (App Bridge) must authenticate with session tokens
  (JWT signed with the app secret), not third-party cookies. Background sync uses the
  offline access token from OAuth.
- **Mandatory compliance webhooks.** `customers/data_request`, `customers/redact` and
  `shop/redact` are declared in `shopify.app.toml` and verified by HMAC. Relay must act on them
  within 30 days (see `parseComplianceWebhook`). On redact, delete the profile and keep a hashed
  suppression entry.
- **Protected customer data, Level 2.** Email, name, phone and address are redacted until the
  app is approved in Partner Dashboard → API access. Request Level 2 early: without it, Relay
  gets customers with no email. The pixel's `init.data.customer.email` has the same limit.
- **Webhooks are not reliable.** Delivery is not guaranteed or ordered, and the response must
  arrive within 5 s. After 8 failed retries Shopify removes the subscription. So: acknowledge
  fast, dedupe on `X-Shopify-Webhook-Id`, order by `X-Shopify-Triggered-At`, and run nightly
  reconciliation (bulk query on `updated_at` + re-run `registerWebhooks`).
- **Pixel privacy.** `runtime_context = "strict"`. Shopify only loads the pixel when
  analytics and marketing consent are granted, and the code also watches `visitorConsentCollected`.

## Pixel → Relay event mapping

| Pixel event             | Relay metric       | Notes |
|-------------------------|--------------------|-------|
| `page_viewed`           | Active on Site     | |
| `product_viewed`        | Viewed Product     | Feeds browse abandonment |
| `product_added_to_cart` | Added to Cart      | |
| `checkout_started`      | Started Checkout   | Same `checkoutToken` as the `checkouts/create` webhook; the API should dedupe |
| `checkout_completed`    | (identity only)    | Sent as Active on Site with `identify: true` to link `clientId` to the email. Placed Order comes from the webhook |

The body is sent as `text/plain` JSON with `keepalive`. This avoids a CORS preflight, so
`/v1/track` must accept `text/plain` and allow CORS from any origin (the key is public).

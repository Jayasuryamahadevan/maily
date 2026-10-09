# Relay

[![CI](https://github.com/Jayasuryamahadevan/maily/actions/workflows/ci.yml/badge.svg)](https://github.com/Jayasuryamahadevan/maily/actions/workflows/ci.yml)

Relay is an evidence-first email marketing platform for Shopify brands and the agencies that run
them. It combines a multi-tenant API, durable worker, Next.js control plane, Shopify integration,
and an MCP server so every send, skip, throttle, and attributed order can be inspected rather than
guessed at.

It is designed around safe defaults: marketing consent is explicit, suppression is enforced before
every send, message delivery is idempotent, and sending capacity is controlled by durable database
reservations rather than per-process counters.

## What Relay includes

- **Revenue opportunities.** Relay reads a brand's own orders, checkouts, product views,
  subscribers and email history and lists where money is being left on the table — abandoned
  checkouts, browsers who never bought, new subscribers and first-time buyers with no follow-up,
  newly lapsed customers, dormant and unengaged subscribers, missing storefront tracking. Each item
  shows its evidence; money is labelled as a fact (value at stake), a planning scenario (declared
  rate and formula, never a forecast) or revenue a live flow actually earned. One click drafts the
  matching library flow for a human to review and activate, and agencies see the same view
  across every brand.
- Agency and brand tenancy with PostgreSQL row-level security (RLS), scoped API keys, sessions,
  magic links, passkeys, and TOTP MFA.
- Profiles, consent history, suppression, identity merge/revert, events, lists, segments, forms,
  CSV ingestion, audit trails, privacy requests, and exports.
- MJML/Liquid templates, campaign preflight checks, durable flow timers, smart sending, quiet
  hours, frequency limits, holdouts, DKIM, one-click unsubscribe, tracking, and attribution.
- SES for production, SMTP/Mailpit for local development, feedback handling, domain warm-up,
  circuit breakers, and strict brand/platform daily send caps.
- Shopify OAuth, signed webhooks, privacy compliance webhooks, backfills, reconciliation, and a
  customer-events pixel extension.
- A scoped Model Context Protocol (MCP) server for AI-assisted reporting, drafting, diagnostics,
  and safe human-approved campaign scheduling.

## Architecture

```text
Next.js control plane ──┐
MCP clients ───────────┼──► Fastify API ──► PostgreSQL (RLS + transactional outbox)
Shopify / SES webhooks ┘                          │
                                                  ▼
                                      durable worker + fair job lanes
                                                  │
                                                  ▼
                               SES (production) / SMTP + Mailpit (development)
```

The API serves synchronous requests and writes transactional jobs. Workers claim those jobs with
`FOR UPDATE SKIP LOCKED`, giving flows and campaigns durable retries without a separate queue
service. See [the architecture document](docs/ARCHITECTURE.md) for the design rationale.

## Quick start

### Prerequisites

- Node.js 22 or newer
- pnpm 11.7 or newer (`corepack enable` is recommended)
- Docker with Docker Compose

### 1. Configure local development

```sh
cp .env.example .env
```

Open `.env` and generate values for the three required local secrets. Keep this file private; it
is intentionally ignored by Git.

```sh
openssl rand -base64 32 # RELAY_MASTER_KEY
openssl rand -base64 32 # RELAY_SIGNING_KEY
openssl rand -base64 32 # SESSION_COOKIE_SECRET
```

The supplied development configuration uses SMTP on `127.0.0.1:1025`, which is Mailpit. It does
not send mail to the public internet.

### 2. Start dependencies and apply the schema

```sh
docker compose up -d
pnpm install --frozen-lockfile

set -a; source .env; set +a
pnpm db:migrate
pnpm db:seed
```

This starts PostgreSQL on `127.0.0.1:5433` and Mailpit on `http://localhost:8025`. The seed creates
a demo agency with an approved brand ("Northwind Outfitters"), ten subscribed profiles, a compliant
template, a segment and a sending domain. It is safe to re-run and refuses to run in production.

To populate the Reports dashboard with representative sends, human engagement, bot/machine activity,
campaign and flow performance, send decisions, orders, attribution, and a Revenue opportunities
snapshot (80 demo shoppers with checkouts, product views and order histories), run
`pnpm demo:analytics` after the base seed. This is a local-development-only, idempotent fixture in a separate **Northwind
Analytics Demo** brand, so it never mixes with existing local work.

`.env.example` sets `RELAY_DEV_SKIP_DNS=true` so the seeded `.test` domain can send to Mailpit.
It is ignored whenever `MAIL_PROVIDER=ses` and must never be set in production.

### 3. Run Relay

Run each process in its own terminal. Source `.env` in every terminal that starts an API, worker,
or MCP process.

```sh
# Terminal 1 — API
set -a; source .env; set +a
pnpm --filter @relay/api dev

# Terminal 2 — durable worker
set -a; source .env; set +a
pnpm --filter @relay/worker dev

# Terminal 3 — web control plane
set -a; source .env; set +a
pnpm --filter @relay/web dev
```

Open these local endpoints:

| Service | URL |
| --- | --- |
| Relay web app | http://localhost:3000 |
| API health | http://localhost:4000/healthz |
| API readiness | http://localhost:4000/readyz |
| Mailpit inbox | http://localhost:8025 |
| Local PostgreSQL | `127.0.0.1:5433` |

### Sign in locally

Relay is passwordless. On `http://localhost:3000/login`, enter `demo@relay.test` (the seeded owner),
then open Mailpit and follow the one-time sign-in link. Any other address creates a new user with
no organizations, and the app walks you through creating one.

### Verify the whole pipeline

With the API and worker running:

```sh
pnpm smoke
```

The smoke test signs in with a magic link, creates and preflights a campaign, sends it through the
worker, checks the DKIM-signed message in Mailpit, follows a tracked click, and performs an RFC 8058
one-click unsubscribe. Each run uses a fresh subscriber, so it can be repeated.

### Or run everything in containers

```sh
docker compose --profile stack up -d --build
```

This builds the images from the repository `Dockerfile`, runs migrations, and starts the API
(`:4000`), worker and web app (`:3000`) against the same Postgres and Mailpit. Run `pnpm db:seed` from
the host afterwards for demo data. `docker compose up -d` without the profile still starts only the
dependencies.

### Optional: run MCP over HTTP

```sh
set -a; source .env; set +a
MCP_TRANSPORT=http RELAY_API_URL=http://127.0.0.1:4000 \
  pnpm --filter @relay/mcp dev
```

The server listens on `http://127.0.0.1:4100/mcp`; its health check is
`http://127.0.0.1:4100/healthz`. Create an **Agent key** in Relay before connecting an MCP client.
The default HTTP transport is stateless, so it can sit behind a load balancer without sticky
sessions. See the [MCP guide](apps/mcp/README.md) for client configuration and the allowed tools.

## Development commands

| Command | Purpose |
| --- | --- |
| `pnpm typecheck` | Type-check every workspace package. |
| `pnpm lint` | ESLint (TypeScript and React Hooks rules). |
| `pnpm test` | Run the unit suite. |
| `pnpm test:integration` | Run the live PostgreSQL integration suite; start Docker first. |
| `pnpm build` | Produce and validate the optimized web production build. |
| `pnpm db:migrate` | Apply pending migrations using `DATABASE_URL_OWNER`. |
| `pnpm db:seed` | Seed local development data (idempotent; refuses `NODE_ENV=production`). |
| `pnpm smoke` | End-to-end check against a running local stack and Mailpit. |

The GitHub Actions workflow runs type checking, lint, unit tests, the production build, migrations,
the seed, integration tests, and a build of every service image on pull requests and on `main`.

## Key safety controls

### Limits and deliverability

- API requests use PostgreSQL-backed fixed-window limits, including response headers and
  `Retry-After` on `429` responses. The default is 600 requests/minute per authenticated
  principal; sensitive routes are stricter.
- Every non-test provider hand-off atomically reserves both a brand slot and a platform slot for
  the current UTC day. A worker crash after provider acceptance fails closed rather than risking a
  duplicate or quota breach.
- `RELAY_PLATFORM_DAILY_SEND_LIMIT`, `RELAY_DEFAULT_BRAND_DAILY_SEND_LIMIT`, and
  `RELAY_MAX_BRAND_DAILY_SEND_LIMIT` create a hard ceiling. Brand settings may only lower the
  approved maximum.
- A throttled brand must have healthy rolling metrics **and** complete the configured recovery
  cooldown (24 hours by default) before automatic recovery.

### CSV profile ingestion

CSV imports use a staged upload endpoint and an asynchronous worker, never request-thread parsing.
They accept only bounded RFC-4180-style CSV input: up to 20 MiB, 100,000 data rows, 64 columns, and
the documented profile/property headers. Imports are non-subscribed by default. A caller must
explicitly attest to a documented consent source before it can mark imported profiles subscribed.
The original CSV is removed after success, validation failure, expiry, or exhausted retries.

### MCP

The MCP server uses the official Streamable HTTP transport. Each stateless request authenticates
with a Relay API key, resolves current scopes, and forwards that key only to the Relay API. The
endpoint accepts bounded `application/json` JSON-RPC input and exposes only tools allowed by the
key's scopes. Sending and flow activation remain subject to human-controlled API permissions.

## Production deployment

Local Docker Compose is for development only. A production release requires:

1. Managed PostgreSQL, private networking, encrypted backups, and a tested restore procedure.
2. TLS for web, API, tracking, and MCP; set `TRUST_PROXY=true` behind a trusted TLS proxy.
3. A secret manager for database URLs and Relay cryptographic keys. Never commit `.env` files.
4. `MAIL_PROVIDER=ses`, AWS credentials/region, verified sending domains, DKIM, SES feedback
   subscribed to `/webhooks/ses` with `SES_SNS_TOPIC_ARNS` set, and conservative explicit quota values.
   Build deployable images with `docker build --target api|worker|web|mcp|migrate .`.
5. Separate API and worker deployments, readiness/liveness monitoring, log aggregation, queue-age
   and dead-letter alerts, and a pre-traffic seed send / unsubscribe / CSV-import verification.

The complete operating checklist, required production environment variables, monitoring targets,
and incident expectations are in [docs/OPERATIONS.md](docs/OPERATIONS.md).

## Repository layout

```text
apps/
  api/          Fastify REST API, auth, tenancy, routes, rate limits
  worker/       durable job worker, send pipeline, flows, imports, feedback
  web/          Next.js control plane
  mcp/          Model Context Protocol server (stdio and Streamable HTTP)
  shopify-app/  Shopify app metadata and Relay pixel extension
packages/
  core/         domain models, validation, preflight, cryptography
  db/           schema migrations, RLS-aware data access, queue and limits
  mail/         rendering, SMTP/SES providers, MIME, DKIM, tracking
  sdk/          typed Relay API client used by MCP and integrations
  shopify/      OAuth, GraphQL, webhook validation, backfills, mappers
docs/           API contract, architecture, production operations
scripts/        end-to-end smoke test
Dockerfile      one multi-target image definition (api, worker, web, mcp, migrate)
```

## Further documentation

- [REST API contract](docs/API.md)
- [System architecture and product rationale](docs/ARCHITECTURE.md)
- [Production operations runbook](docs/OPERATIONS.md)
- [MCP setup and tool reference](apps/mcp/README.md)

## Stopping local services

Stop each Node process with `Ctrl+C`. To stop the local dependency stack:

```sh
docker compose down
```

To also delete the local PostgreSQL volume and all local development data, use
`docker compose down -v`. This is destructive.

## License

No license has been declared yet. Do not assume permission to redistribute or use this software
outside its owner-approved context.

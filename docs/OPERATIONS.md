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

## Deployment order

1. Run `pnpm install --frozen-lockfile`, `pnpm typecheck`, `pnpm test`, and `pnpm build`.
2. Back up the managed Postgres instance and verify a restore in an isolated project.
3. Run migrations using the owner-only credential: `pnpm --filter @relay/db migrate`.
4. Deploy API and worker separately. Start at least two worker replicas only after checking the
   provider quota, connection-pool limits, and queue depth.
5. Put API, web, tracking, and MCP behind TLS. Keep Postgres and workers private. MCP HTTP is
   stateless by default; do not enable stateful MCP sessions without sticky routing.
6. Send a seed test message through SES and verify delivery, feedback webhooks, unsubscribe, and
   a CSV import in the production environment before accepting customer traffic.

## Monitoring and response

Probe `/healthz` for liveness and `/readyz` for database readiness. Alert on non-2xx readiness,
worker restarts, queue `dead` jobs, queue age, database connection exhaustion, SES complaint/bounce
events, and a brand transition to `throttled` or `paused`. Centralize the structured Pino logs and
retain audit/enforcement records according to the signed DPA and retention policy.

Run a quarterly restore drill. A backup that has not been restored is not a recovery plan.

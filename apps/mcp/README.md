# Relay MCP server

Exposes one Relay brand to AI agents over the [Model Context Protocol](https://modelcontextprotocol.io).
Agents can investigate ("why didn't Jane get the abandoned-cart email?"), read reports, and **draft**
segments, templates, campaigns and flows. Humans stay in control of sending and activation.

## 1. Create an agent API key

In Relay: **Settings → API keys → New key**, tick **Agent key**. Agent keys default to
`AGENT_DEFAULT_SCOPES` (`@relay/core`): every `*:read` scope plus `segments:write`,
`templates:write`, `campaigns:write` and `flows:write`. They do **not** include `campaigns:send`,
`flows:activate`, `events:write`, `profiles:write` or `data:erase`. The secret (`rk_live_<id>_<secret>`)
is shown once.

## 2. Run it

| Env var | Default | Notes |
|---|---|---|
| `RELAY_API_URL` | `http://localhost:4000` | Relay API base URL |
| `RELAY_API_KEY` | — | Required in stdio mode |
| `RELAY_BRAND_ID` | from the key | Optional; keys are bound to one brand, and a mismatch is an error |
| `MCP_TRANSPORT` | `stdio` | `http` is the same as `--http` |
| `MCP_PORT` | `4100` | HTTP mode |
| `MCP_HOST` | `127.0.0.1` | HTTP mode bind address. Put TLS in front before exposing it |
| `MCP_STATEFUL_SESSIONS` | `false` | Set only for SSE clients behind sticky routing; stateless HTTP is production default |

### Claude Code (stdio)

```sh
claude mcp add relay \
  -e RELAY_API_URL=http://localhost:4000 \
  -e RELAY_API_KEY=rk_live_xxx_yyy \
  -- npx tsx /absolute/path/to/mailmodule/apps/mcp/src/main.ts
```

Alternatively, install the Claude Code plugin in [`plugin/`](../../plugin/README.md). It adds skills and connects over HTTP.

### Claude Desktop (`claude_desktop_config.json`)

```json
{
  "mcpServers": {
    "relay": {
      "command": "npx",
      "args": ["tsx", "/absolute/path/to/mailmodule/apps/mcp/src/main.ts"],
      "env": {
        "RELAY_API_URL": "http://localhost:4000",
        "RELAY_API_KEY": "rk_live_xxx_yyy"
      }
    }
  }
}
```

### HTTP (Streamable HTTP, shared server)

```sh
RELAY_API_URL=https://api.relay.example MCP_PORT=4100 npx tsx apps/mcp/src/main.ts --http
# endpoint: http://127.0.0.1:4100/mcp   health: /healthz
claude mcp add --transport http relay http://localhost:4100/mcp \
  --header "Authorization: Bearer rk_live_xxx_yyy"
```

In HTTP mode the server holds no credentials of its own:

- Every request must carry `Authorization: Bearer <relay api key>`.
- POSTs must be `application/json` JSON-RPC and are bounded to 4 MiB before parsing.
- In the default stateless mode, every request calls `/v1/auth/whoami` with that key, then builds a scoped server for that one request. This makes revocation and scope changes immediate and allows any replica to serve any call.
- Each tool call forwards the key from *that* HTTP request to the Relay API. The key is never written anywhere.
- Stateful sessions are available only for SSE clients that require them; they retain only a SHA-256 key fingerprint, expire after 30 minutes idle, and require sticky routing.

## 3. Tools

Each tool is registered only if the key has **all** the scopes it needs.

| Tool | Scopes | Effect |
|---|---|---|
| `whoami` | – | read |
| `search_profiles`, `get_profile`, `explain_profile`, `profile_timeline` | `profiles:read` | read |
| `list_segments`, `preview_segment` | `segments:read` | read (preview is a dry run) |
| `create_segment` | `segments:write` | draft |
| `list_templates`, `get_template`, `render_template` | `templates:read` | read |
| `create_template` | `templates:write` | draft |
| `list_campaigns`, `campaign_preflight`, `campaign_report` | `campaigns:read` | read |
| `create_campaign_draft` | `campaigns:write` | draft |
| `request_campaign_send` | `campaigns:write` | **submits for sending** (see below) |
| `list_flows`, `get_flow`, `validate_flow`, `flow_library` | `flows:read` | read |
| `flow_report` | `flows:read` + `reports:read` | read |
| `simulate_flow` | `flows:read` + `profiles:read` | dry run, no sends |
| `create_flow_draft` | `flows:write` | draft; never live |
| `operating_brief` | `reports:read` + `campaigns:read` + `flows:read` + `deliverability:read` + `settings:read` | read; cross-functional evidence only |
| `revenue_opportunities` | `reports:read` + `flows:read` | read; ranked opportunities with evidence, labelled scenarios and realized results |
| `integration_health` | `settings:read` | read Shopify sync evidence |
| `deliverability_status` | `deliverability:read` | read |
| `attribution_report`, `billing_usage` | `reports:read` | read |
| `track_event` | `events:write` | records a real event (may trigger live flows) |

Resources: `relay://docs/segment-dsl` and `relay://docs/flow-dsl`. These are markdown references built from
`@relay/core`, and the test suite validates every example in them.
Prompts: `diagnose_deliverability`, `build_abandoned_cart_flow`.

Tools carry MCP annotations (`readOnlyHint`, `destructiveHint`, `idempotentHint`, `openWorldHint`).
Results are a short text summary plus the JSON as `structuredContent`. Lists are capped at 50 items
and include `nextCursor`. Errors come back as `isError` with the API's `code` and `message`, never a stack trace.

## 4. Security model

- **Scoped keys.** The server offers only what the key allows, and the API enforces every scope again on its side.
- **Humans approve sends.** `request_campaign_send` first re-runs preflight and refuses if anything is blocking. It then calls `POST /campaigns/:id/schedule`:
  - Without `campaigns:send` (the agent default), the campaign becomes `pending_approval` and nothing is sent until a human approves it in the UI.
  - Granting `campaigns:send` to an agent key is an explicit human decision to allow unattended sends.
- **Things no tool can do**, whatever the key's scopes (the API also requires `campaigns:send`, which agent keys lack by default, to approve, resume or cancel a campaign; pausing needs only `campaigns:write`):
  - activate a flow
  - approve, resume or cancel a campaign
  - erase or unsubscribe a profile
  - remove a suppression
  - override a deliverability pause
- **Audit trail.** Every API call made through an agent key appears in the brand audit log as `agent:<keyId>`. Revoke the key to cut off the agent at once.
- **Idempotency.** Every POST carries an `Idempotency-Key`, so retries never create duplicates.
- **Commerce evidence.** `integration_health` reports durable connection, initial-sync and reconciliation checks. It deliberately does not treat a quiet store with no recent webhook as broken. Agents can diagnose the state but cannot request reconciliation; that remains a confirmed human action in the Integrations screen.
- **Revenue opportunities.** `revenue_opportunities` reads the latest worker-computed snapshot. Each item separates facts (value at stake), planning scenarios (declared rate and formula) and measured results, and names the library flow or campaign to draft. Acting stays draft-only for agents: a human activates the flow.
- **Operating evidence.** `operating_brief` is the broad first-look diagnostic: audience, content/sender, campaigns, flows, deliverability, commerce and measurement. It exposes only aggregate evidence and navigation hints; campaign preflight and human approval remain the only route to a real send.

## Development

```sh
npx vitest run packages/sdk apps/mcp
npx tsc -p tsconfig.json --noEmit
npx @modelcontextprotocol/inspector npx tsx apps/mcp/src/main.ts   # interactive testing
```

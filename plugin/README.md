# Relay plugin for Claude Code

This plugin connects Claude Code to [Relay](../docs/ARCHITECTURE.md) through the Relay MCP server (`apps/mcp`). It adds three skills:

| Skill | Use it when |
|---|---|
| `relay-flow-builder` | Designing flows with the DSL. Validates and simulates before proposing; knows the defaults for re-entry, holdouts, exit on `Placed Order`, and smart sending. |
| `relay-deliverability-doctor` | Diagnosing delivery problems from Relay evidence against the Gmail, Yahoo and SES thresholds. Recommends legitimate fixes only. |
| `relay-campaign-review` | Before any send: the checklist covers consent, suppression, unsubscribe, postal address, honest subjects, holdout and smart sending. |

## Requirements

1. **A running Relay MCP server in HTTP mode.** The plugin uses the HTTP transport rather than spawning a local process, so it does not depend on where the repository is checked out:

   ```sh
   RELAY_API_URL=http://localhost:4000 npx tsx apps/mcp/src/main.ts --http   # listens on :4100/mcp
   ```

2. **Environment variables** in the shell that launches `claude`:

   | Variable | Required | Default |
   |---|---|---|
   | `RELAY_API_KEY` | yes | An **agent** API key (`rk_live_…`) from Relay → Settings → API keys |
   | `RELAY_MCP_URL` | no | `http://localhost:4100/mcp` |

   `.mcp.json` sends `Authorization: Bearer ${RELAY_API_KEY}` to `${RELAY_MCP_URL:-http://localhost:4100/mcp}`. The MCP server forwards the key to the Relay API on every call and never stores it.

## Install

From a local checkout:

```sh
export RELAY_API_KEY=rk_live_xxx_yyy
claude --plugin-dir ./plugin
```

Or add this repository as a marketplace and install from it:

```sh
/plugin marketplace add /path/to/mailmodule   # needs a .claude-plugin/marketplace.json at the repo root that lists ./plugin
/plugin install relay
```

Check the connection with `/mcp`: the `relay` server should be listed as connected. Then ask *"who am I in Relay?"*, which runs the `whoami` tool and shows the key's scopes and any tools that are unavailable.

## Without the plugin

To use stdio instead, add the server directly (no skills):

```sh
claude mcp add relay -e RELAY_API_KEY=rk_live_xxx_yyy -e RELAY_API_URL=http://localhost:4000 \
  -- npx tsx /absolute/path/to/mailmodule/apps/mcp/src/main.ts
```

## Safety

- Agent keys can read and draft but cannot send or activate (`AGENT_DEFAULT_SCOPES`).
- Sends requested by an agent become `pending_approval` until a human approves them.
- Every action is audited as `agent:<keyId>`.

See [`apps/mcp/README.md`](../apps/mcp/README.md) for the full security model and tool list.

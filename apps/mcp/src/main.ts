#!/usr/bin/env node
/**
 * Relay MCP server entry point.
 *
 *   stdio (default):  RELAY_API_KEY=rk_live_... tsx apps/mcp/src/main.ts
 *   HTTP:             tsx apps/mcp/src/main.ts --http    (or MCP_TRANSPORT=http)
 *
 * Env: RELAY_API_URL (default http://localhost:4000), RELAY_API_KEY (stdio only),
 *      RELAY_BRAND_ID (optional; API keys are bound to one brand), MCP_PORT (default 4100),
 *      MCP_HOST (default 127.0.0.1).
 * Logs go to stderr only: stdout is the MCP stdio channel.
 */
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { RelayClient } from '@relay/sdk';
import { resolveContext } from './context.js';
import { startHttpServer } from './http.js';
import { createRelayMcpServer, toolsForScopes } from './server.js';

const log = (m: string) => process.stderr.write(`[relay-mcp] ${m}\n`);

function port(value: string | undefined): number {
  const parsed = Number(value ?? 4100);
  if (!Number.isInteger(parsed) || parsed < 1 || parsed > 65_535) throw new Error(`Invalid MCP_PORT: ${value}`);
  return parsed;
}

async function main() {
  const env = process.env;
  const apiUrl = env.RELAY_API_URL || 'http://localhost:4000';
  const brandId = env.RELAY_BRAND_ID || undefined;
  const http = process.argv.includes('--http') || env.MCP_TRANSPORT === 'http';

  if (http) {
    startHttpServer({ apiUrl, port: port(env.MCP_PORT), host: env.MCP_HOST || '127.0.0.1', brandId, statefulSessions: env.MCP_STATEFUL_SESSIONS === 'true', log });
    return;
  }

  const apiKey = env.RELAY_API_KEY;
  if (!apiKey) throw new Error('RELAY_API_KEY is required for stdio mode (create an agent key in Relay → Settings → API keys).');
  const client = new RelayClient({ baseUrl: apiUrl, apiKey, userAgent: 'relay-mcp/0.1.0' });
  const ctx = await resolveContext(client, brandId);
  const server = createRelayMcpServer({ client, brandId: ctx.brandId, scopes: ctx.scopes });
  await server.connect(new StdioServerTransport());
  log(`connected (stdio) as ${ctx.actor} on brand ${ctx.brandId}; ${toolsForScopes(ctx.scopes).length} tools enabled`);
}

main().catch((err) => {
  log(`fatal: ${err instanceof Error ? err.message : String(err)}`);
  process.exit(1);
});

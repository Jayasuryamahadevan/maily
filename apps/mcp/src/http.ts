/**
 * Streamable HTTP transport for the Relay MCP server (one MCP session per client).
 *
 * Auth: every request must carry `Authorization: Bearer <relay api key>`. The key is forwarded to
 * the Relay API on each tool call via the request's authInfo and is never persisted. The session
 * remembers only a SHA-256 of the key, to refuse requests that reuse a session id with another key.
 */
import { createHash, randomUUID } from 'node:crypto';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { isInitializeRequest } from '@modelcontextprotocol/sdk/types.js';
import type { AuthInfo } from '@modelcontextprotocol/sdk/server/auth/types.js';
import { RelayApiError, RelayClient, type FetchLike } from '@relay/sdk';
import { resolveContext } from './context.js';
import { createRelayMcpServer } from './server.js';

export interface HttpOptions {
  apiUrl: string;
  port: number;
  host?: string;
  path?: string;
  brandId?: string;
  fetchImpl?: FetchLike;
  /** Idle sessions are closed after this long. Default 30 minutes. */
  idleMs?: number;
  /** Stateful SSE sessions require sticky routing. Production defaults to stateless JSON responses. */
  statefulSessions?: boolean;
  log?: (msg: string) => void;
}

interface Session { transport: StreamableHTTPServerTransport; keyHash: string; lastSeen: number; keyId: string }

const MAX_BODY = 4 * 1024 * 1024;
const sha256 = (s: string) => createHash('sha256').update(s).digest('hex');

class HttpInputError extends Error {
  constructor(readonly status: number, message: string) { super(message); }
}

function bearer(req: IncomingMessage): string | null {
  const h = req.headers.authorization;
  const m = typeof h === 'string' ? /^Bearer\s+(\S+)\s*$/i.exec(h) : null;
  return m?.[1] ?? null;
}

function jsonRpcError(res: ServerResponse, status: number, message: string, headers: Record<string, string> = {}) {
  if (res.headersSent) return;
  res.writeHead(status, { 'content-type': 'application/json', ...headers });
  res.end(JSON.stringify({ jsonrpc: '2.0', error: { code: -32000, message }, id: null }));
}

async function readJson(req: IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const c of req) {
    size += (c as Buffer).length;
    if (size > MAX_BODY) throw new HttpInputError(413, 'Request body exceeds the 4 MiB limit');
    chunks.push(c as Buffer);
  }
  const text = Buffer.concat(chunks).toString('utf8');
  if (!text) throw new HttpInputError(400, 'JSON-RPC request body is required');
  try { return JSON.parse(text); } catch { throw new HttpInputError(400, 'Invalid JSON body'); }
}

export function startHttpServer(o: HttpOptions): Server {
  const path = o.path ?? '/mcp';
  const idleMs = o.idleMs ?? 30 * 60_000;
  const statefulSessions = o.statefulSessions ?? false;
  const log = o.log ?? ((m: string) => process.stderr.write(`[relay-mcp] ${m}\n`));
  const sessions = new Map<string, Session>();
  const clientFor = (token: string) => new RelayClient({ baseUrl: o.apiUrl, apiKey: token, fetchImpl: o.fetchImpl, userAgent: 'relay-mcp/0.1.0' });

  const sweep = statefulSessions ? setInterval(() => {
    const now = Date.now();
    for (const [id, s] of sessions) {
      if (now - s.lastSeen > idleMs) {
        sessions.delete(id);
        void s.transport.close().catch(() => undefined);
      }
    }
  }, 60_000) : undefined;
  sweep?.unref();

  const http = createServer(async (req, res) => {
    try {
      const url = new URL(req.url ?? '/', 'http://localhost');
      if (url.pathname === '/healthz') { res.writeHead(200, { 'content-type': 'text/plain' }).end('ok'); return; }
      if (url.pathname !== path) { res.writeHead(404).end(); return; }
      if (!['POST', 'GET', 'DELETE'].includes(req.method ?? '')) { res.writeHead(405, { allow: 'GET, POST, DELETE' }).end(); return; }

      const token = bearer(req);
      if (!token) {
        jsonRpcError(res, 401, 'Missing Authorization: Bearer <relay api key>', { 'www-authenticate': 'Bearer realm="relay"' });
        return;
      }
      if (req.method === 'POST') {
        const contentType = String(req.headers['content-type'] ?? '').toLowerCase();
        if (!/^application\/json(?:\s*;|$)/.test(contentType)) {
          jsonRpcError(res, 415, 'Content-Type must be application/json');
          return;
        }
        const declared = Number(req.headers['content-length']);
        if (Number.isFinite(declared) && declared > MAX_BODY) {
          jsonRpcError(res, 413, 'Request body exceeds the 4 MiB limit');
          return;
        }
      }
      let body: unknown;
      try { body = req.method === 'POST' ? await readJson(req) : undefined; }
      catch (err) {
        if (err instanceof HttpInputError) { jsonRpcError(res, err.status, err.message); return; }
        throw err;
      }

      // Stateless Streamable HTTP is the safe default for a horizontally scaled MCP service.
      // The SDK requires a fresh stateless transport for every request; resolving whoami each
      // time also means key revocation and scope changes take effect immediately.
      if (!statefulSessions) {
        if (req.method !== 'POST') { res.writeHead(405, { allow: 'POST' }).end(); return; }
        let ctx;
        try {
          ctx = await resolveContext(clientFor(token), o.brandId);
        } catch (err) {
          const status = err instanceof RelayApiError && (err.status === 401 || err.status === 403) ? 401 : 502;
          const msg = err instanceof RelayApiError ? `Relay API rejected the key: ${err.code}` : `Could not resolve Relay context: ${(err as Error).message}`;
          jsonRpcError(res, status, msg, status === 401 ? { 'www-authenticate': 'Bearer realm="relay", error="invalid_token"' } : {});
          return;
        }
        const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
        const mcp = createRelayMcpServer({
          client: (extra) => {
            const presented = extra.authInfo?.token;
            if (!presented) throw new Error('No API key on this request');
            return clientFor(presented);
          },
          brandId: ctx.brandId,
          scopes: ctx.scopes,
        });
        await mcp.connect(transport);
        (req as IncomingMessage & { auth?: AuthInfo }).auth = { token, clientId: ctx.actor, scopes: ctx.scopes };
        await transport.handleRequest(req as IncomingMessage & { auth?: AuthInfo }, res, body);
        await transport.close();
        return;
      }

      const sid = req.headers['mcp-session-id'];
      const sessionId = Array.isArray(sid) ? sid[0] : sid;
      const session = sessionId ? sessions.get(sessionId) : undefined;

      if (session) {
        if (session.keyHash !== sha256(token)) { jsonRpcError(res, 403, 'Session belongs to a different API key'); return; }
      } else if (req.method === 'POST' && !sessionId && isInitializeRequest(body)) {
        let ctx;
        try {
          ctx = await resolveContext(clientFor(token), o.brandId);
        } catch (err) {
          const status = err instanceof RelayApiError && (err.status === 401 || err.status === 403) ? 401 : 502;
          const msg = err instanceof RelayApiError ? `Relay API rejected the key: ${err.code}` : `Could not resolve Relay context: ${(err as Error).message}`;
          jsonRpcError(res, status, msg, status === 401 ? { 'www-authenticate': 'Bearer realm="relay", error="invalid_token"' } : {});
          return;
        }
        const keyHash = sha256(token);
        const keyId = ctx.actor;
        const transport: StreamableHTTPServerTransport = new StreamableHTTPServerTransport({
          sessionIdGenerator: () => randomUUID(),
          onsessioninitialized: (id) => { sessions.set(id, { transport, keyHash, keyId, lastSeen: Date.now() }); log(`session ${id} opened for ${keyId}`); },
          onsessionclosed: (id) => { sessions.delete(id); },
        });
        transport.onclose = () => { if (transport.sessionId) sessions.delete(transport.sessionId); };
        const mcp = createRelayMcpServer({
          // Per call, use the key presented on *that* HTTP request (never a stored copy).
          client: (extra) => {
            const t = extra.authInfo?.token;
            if (!t) throw new Error('No API key on this request');
            return clientFor(t);
          },
          brandId: ctx.brandId,
          scopes: ctx.scopes,
        });
        await mcp.connect(transport);
        (req as IncomingMessage & { auth?: AuthInfo }).auth = { token, clientId: keyId, scopes: ctx.scopes };
        await transport.handleRequest(req as IncomingMessage & { auth?: AuthInfo }, res, body);
        return;
      } else {
        jsonRpcError(res, sessionId ? 404 : 400, sessionId ? 'Unknown or expired session' : 'Bad Request: no valid session; send initialize first');
        return;
      }

      session.lastSeen = Date.now();
      (req as IncomingMessage & { auth?: AuthInfo }).auth = { token, clientId: session.keyId, scopes: [] };
      await session.transport.handleRequest(req as IncomingMessage & { auth?: AuthInfo }, res, body);
    } catch (err) {
      log(`request error: ${(err as Error).message}`);
      jsonRpcError(res, 500, 'Internal server error');
    }
  });

  http.on('close', () => {
    if (sweep) clearInterval(sweep);
    for (const s of sessions.values()) void s.transport.close().catch(() => undefined);
    sessions.clear();
  });
  http.listen(o.port, o.host ?? '127.0.0.1', () => log(`listening on http://${o.host ?? '127.0.0.1'}:${o.port}${path} (Relay API ${o.apiUrl})`));
  return http;
}

/**
 * Prometheus text exposition for operators: `GET /metrics` on a separate internal listener
 * (METRICS_PORT, off by default), never on the public API port.
 *
 * When the listener binds beyond loopback every scrape must send
 * `Authorization: Bearer <METRICS_TOKEN>`; a set token is always enforced. Gauges are platform-wide aggregates (counts and ages, never tenant rows or identifiers) read
 * with the system role under a short statement timeout and cached briefly, so a scraper — or
 * several API replicas being scraped — cannot add meaningful database load.
 */
import { createHash, timingSafeEqual } from 'node:crypto';
import { monitorEventLoopDelay } from 'node:perf_hooks';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { Db } from '@relay/db';
import type { AppCtx } from './context.js';

export type Labels = Record<string, string>;
export interface Sample { name: string; help: string; type: 'gauge' | 'counter'; values: { labels?: Labels; value: number }[] }

const esc = (v: string) => v.replace(/\\/g, '\\\\').replace(/\n/g, '\\n').replace(/"/g, '\\"');

/** Renders samples in the Prometheus 0.0.4 text format. */
export function renderPrometheus(samples: Sample[]): string {
  const out: string[] = [];
  for (const s of samples) {
    out.push(`# HELP ${s.name} ${s.help}`, `# TYPE ${s.name} ${s.type}`);
    for (const v of s.values) {
      const labels = v.labels && Object.keys(v.labels).length
        ? `{${Object.entries(v.labels).map(([k, val]) => `${k}="${esc(val)}"`).join(',')}}` : '';
      out.push(`${s.name}${labels} ${Number.isFinite(v.value) ? v.value : 0}`);
    }
  }
  return `${out.join('\n')}\n`;
}

const digest = (s: string) => createHash('sha256').update(s).digest();

/** Constant-time bearer check. An unset token means metrics are disabled. */
export function metricsAuthorized(req: Pick<IncomingMessage, 'headers'>, token: string): boolean {
  if (!token) return false;
  const h = req.headers.authorization;
  const m = typeof h === 'string' ? /^Bearer\s+(\S+)\s*$/i.exec(h) : null;
  return !!m && timingSafeEqual(digest(m[1]!), digest(token));
}

const LANES = ['realtime', 'bulk', 'maintenance'] as const;

/** Platform gauges. Each query is index-backed (see migrations 0001/0020/0025). */
export async function collectPlatformMetrics(sys: Db): Promise<Sample[]> {
  return sys.tx(async (tx) => {
    const jobs = (await tx.query(`
      SELECT lane, status, count(*)::int AS n,
             COALESCE(EXTRACT(EPOCH FROM now() - min(run_at) FILTER (WHERE status = 'queued' AND run_at <= now())), 0)::float AS oldest_due_seconds
      FROM jobs WHERE status IN ('queued','running','dead') GROUP BY lane, status`)).rows;
    const dueJobs = (await tx.query(`SELECT lane, count(*)::int AS n FROM jobs WHERE status = 'queued' AND run_at <= now() GROUP BY lane`)).rows;
    const webhooks = (await tx.query(`
      SELECT provider, status, count(*)::int AS n, COALESCE(EXTRACT(EPOCH FROM now() - min(received_at)), 0)::float AS oldest_seconds
      FROM inbound_webhooks WHERE status IN ('pending','error') GROUP BY provider, status`)).rows;
    const brands = (await tx.query(`SELECT send_status, count(*)::int AS n FROM brands GROUP BY send_status`)).rows;
    const segErr = await tx.query(`SELECT count(*)::int AS n FROM segments WHERE eval_status = 'error'`);
    const ambiguous = await tx.query(`SELECT count(*)::int AS n FROM messages WHERE status = 'failed' AND created_at > now() - interval '24 hours' AND error LIKE 'ambiguous:%'`);
    const accounting = await tx.query(`SELECT count(*)::int AS n FROM messages WHERE accounting_pending AND sent_at < now() - interval '5 minutes'`);
    const flowLag = await tx.query(`
      SELECT count(*)::int AS n, COALESCE(EXTRACT(EPOCH FROM now() - min(next_run_at)), 0)::float AS oldest_seconds
      FROM flow_runs WHERE status IN ('active','waiting','waiting_event') AND next_run_at <= now() - interval '1 minute'`);

    const byLane = (status: string, field: 'n' | 'oldest_due_seconds') =>
      LANES.map((lane) => ({ labels: { lane }, value: Number(jobs.find((r) => r.lane === lane && r.status === status)?.[field] ?? 0) }));
    return [
      { name: 'relay_jobs_due', help: 'Queued jobs whose run_at has passed (backlog), by lane.', type: 'gauge',
        values: LANES.map((lane) => ({ labels: { lane }, value: Number(dueJobs.find((r) => r.lane === lane)?.n ?? 0) })) },
      { name: 'relay_jobs_queued', help: 'Queued jobs including future-scheduled ones, by lane.', type: 'gauge', values: byLane('queued', 'n') },
      { name: 'relay_jobs_oldest_due_age_seconds', help: 'Age of the oldest due queued job, by lane (queue latency).', type: 'gauge', values: byLane('queued', 'oldest_due_seconds') },
      { name: 'relay_jobs_running', help: 'Jobs currently leased by a worker, by lane.', type: 'gauge', values: byLane('running', 'n') },
      { name: 'relay_jobs_dead', help: 'Dead-lettered jobs awaiting operator attention, by lane.', type: 'gauge', values: byLane('dead', 'n') },
      { name: 'relay_webhooks_unprocessed', help: 'Inbound webhooks not yet processed, by provider and status.', type: 'gauge',
        values: webhooks.map((r) => ({ labels: { provider: String(r.provider), status: String(r.status) }, value: Number(r.n) })) },
      { name: 'relay_webhooks_oldest_unprocessed_age_seconds', help: 'Age of the oldest unprocessed inbound webhook, by provider and status.', type: 'gauge',
        values: webhooks.map((r) => ({ labels: { provider: String(r.provider), status: String(r.status) }, value: Number(r.oldest_seconds) })) },
      { name: 'relay_brands_by_send_status', help: 'Brands by send status (alert on throttled/paused increases).', type: 'gauge',
        values: ['active', 'warming', 'throttled', 'paused', 'under_review'].map((st) => ({ labels: { status: st }, value: Number(brands.find((r) => r.send_status === st)?.n ?? 0) })) },
      { name: 'relay_segments_eval_error', help: "Segments with eval_status='error'.", type: 'gauge', values: [{ value: Number(segErr.rows[0]?.n ?? 0) }] },
      { name: 'relay_messages_ambiguous_failed_24h', help: "Messages failed as 'ambiguous:' (possibly delivered, never retried) in the last 24 hours.", type: 'gauge', values: [{ value: Number(ambiguous.rows[0]?.n ?? 0) }] },
      { name: 'relay_messages_accounting_pending', help: 'Sent messages whose rollups/timeline accounting is still pending after 5 minutes.', type: 'gauge', values: [{ value: Number(accounting.rows[0]?.n ?? 0) }] },
      { name: 'relay_flow_runs_overdue', help: 'Live flow runs whose timer is more than a minute overdue.', type: 'gauge', values: [{ value: Number(flowLag.rows[0]?.n ?? 0) }] },
      { name: 'relay_flow_runs_oldest_overdue_age_seconds', help: 'How far behind the most overdue live flow timer is.', type: 'gauge', values: [{ value: Number(flowLag.rows[0]?.oldest_seconds ?? 0) }] },
    ] satisfies Sample[];
  }, { statementTimeoutMs: 5_000 });
}

/** Process-local gauges shared by API and worker shapes. */
export function processMetrics(prefix: string, pools: Record<string, Db>, loopDelay: { percentile(p: number): number; mean: number }): Sample[] {
  const mem = process.memoryUsage();
  const poolSample = (name: string, help: string, pick: (s: ReturnType<Db['stats']>) => number): Sample => ({
    name, help, type: 'gauge', values: Object.entries(pools).map(([pool, db]) => ({ labels: { pool }, value: pick(db.stats()) })),
  });
  return [
    { name: `${prefix}_up`, help: 'Process is running.', type: 'gauge', values: [{ value: 1 }] },
    { name: `${prefix}_process_uptime_seconds`, help: 'Process uptime.', type: 'gauge', values: [{ value: Math.round(process.uptime()) }] },
    { name: `${prefix}_process_resident_memory_bytes`, help: 'Resident set size.', type: 'gauge', values: [{ value: mem.rss }] },
    { name: `${prefix}_nodejs_heap_used_bytes`, help: 'V8 heap in use.', type: 'gauge', values: [{ value: mem.heapUsed }] },
    { name: `${prefix}_nodejs_eventloop_delay_p99_seconds`, help: 'Event-loop delay, 99th percentile since start.', type: 'gauge', values: [{ value: loopDelay.percentile(99) / 1e9 }] },
    poolSample(`${prefix}_db_pool_connections`, 'Open pooled database connections.', (s) => s.total),
    poolSample(`${prefix}_db_pool_idle`, 'Idle pooled database connections.', (s) => s.idle),
    poolSample(`${prefix}_db_pool_waiting`, 'Queries waiting for a pooled connection (exhaustion when sustained > 0).', (s) => s.waiting),
    poolSample(`${prefix}_db_pool_max`, 'Configured pool size.', (s) => s.max),
  ];
}

export function startLoopDelayMonitor() {
  const h = monitorEventLoopDelay({ resolution: 20 });
  h.enable();
  return h;
}

export const isLoopback = (host: string) => host === '127.0.0.1' || host === '::1' || host === 'localhost';

/**
 * The internal metrics listener's request handler. Separate from the public API port so the
 * endpoint is never routed by the load balancer and never passes through API-key authentication.
 * A token is required whenever the listener is reachable beyond loopback.
 */
export function metricsRequestHandler(ctx: AppCtx, state: { draining: boolean }, o: { requireToken: boolean; cacheMs?: number }) {
  const loop = startLoopDelayMonitor();
  const cacheMs = o.cacheMs ?? 10_000;
  let cache: { at: number; samples: Sample[] } | null = null;
  let inflight: Promise<Sample[]> | null = null;
  const handler = async (req: IncomingMessage, res: ServerResponse) => {
    const path = (req.url ?? '/').split('?')[0];
    if (req.method !== 'GET' || path !== '/metrics') { res.writeHead(404, { 'content-type': 'text/plain' }).end('not found\n'); return; }
    if ((o.requireToken || ctx.cfg.metricsToken) && !metricsAuthorized(req, ctx.cfg.metricsToken)) {
      res.writeHead(401, { 'content-type': 'text/plain', 'www-authenticate': 'Bearer realm="relay-metrics"' }).end('unauthorized\n');
      return;
    }
    let platform: Sample[] = cache?.samples ?? [];
    let scrapeError = 0;
    try {
      if (!cache || Date.now() - cache.at > cacheMs) {
        inflight ??= collectPlatformMetrics(ctx.sys).finally(() => { inflight = null; });
        cache = { at: Date.now(), samples: await inflight };
      }
      platform = cache.samples;
    } catch {
      scrapeError = 1;
    }
    const body = renderPrometheus([
      ...processMetrics('relay_api', { app: ctx.db, system: ctx.sys }, loop),
      { name: 'relay_api_draining', help: 'The API received SIGTERM and is draining.', type: 'gauge', values: [{ value: state.draining ? 1 : 0 }] },
      { name: 'relay_metrics_collection_error', help: 'The last platform metrics query failed (values may be stale).', type: 'gauge', values: [{ value: scrapeError }] },
      ...platform,
    ]);
    res.writeHead(200, { 'content-type': 'text/plain; version=0.0.4; charset=utf-8', 'cache-control': 'no-store' }).end(body);
  };
  return { handler, close: () => loop.disable() };
}

/** Starts the internal metrics listener (METRICS_PORT). Resolves once listening. */
export async function startMetricsServer(ctx: AppCtx, state: { draining: boolean }, port: number, host: string): Promise<Server> {
  const { handler, close } = metricsRequestHandler(ctx, state, { requireToken: !isLoopback(host) });
  const server = createServer((req, res) => { handler(req, res).catch(() => { if (!res.headersSent) res.writeHead(500).end(); }); });
  server.requestTimeout = 10_000;
  server.headersTimeout = 5_000;
  server.on('close', close);
  await new Promise<void>((resolve, reject) => { server.once('error', reject); server.listen(port, host, () => resolve()); });
  return server;
}

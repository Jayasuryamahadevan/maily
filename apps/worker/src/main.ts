/**
 * Worker entrypoint: lane pollers + scheduler, graceful shutdown on SIGTERM
 * (stop claiming, finish in-flight jobs, then exit — leases expire if we're killed).
 */
import { claim, complete, fail, type Lane } from '@relay/db';
import { ProviderError } from '@relay/mail';
import { loadConfig } from './config.js';
import { createContext, type Ctx } from './context.js';
import { handlers } from './jobs.js';
import { failProfileImport } from './imports.js';
import { startScheduler } from './scheduler.js';

async function runLane(ctx: Ctx, lane: Lane, concurrency: number, signal: AbortSignal) {
  let inFlight = 0;
  const idle = () => new Promise((r) => setTimeout(r, inFlight ? 100 : 500));
  while (!signal.aborted) {
    const free = concurrency - inFlight;
    if (free <= 0) { await idle(); continue; }
    let jobs;
    try { jobs = await claim(ctx.db, lane, ctx.cfg.workerId, free); } catch (e) { ctx.log.error({ err: e }, 'claim failed'); await idle(); continue; }
    if (jobs.length === 0) { await idle(); continue; }
    for (const job of jobs) {
      inFlight++;
      const h = handlers[job.kind];
      const started = Date.now();
      (async () => {
        try {
          if (!h) throw new Error(`No handler for job kind ${job.kind}`);
          await h(ctx, job);
          await complete(ctx.db, job.id);
          ctx.log.debug({ job: job.id, kind: job.kind, ms: Date.now() - started }, 'job done');
        } catch (e) {
          const retryAfter = e instanceof ProviderError ? e.retryAfterMs : undefined;
          const r = await fail(ctx.db, job, e, retryAfter);
          // Queue retries protect against transient infrastructure faults. A CSV source is
          // sensitive contact data, though, so never leave it attached to a dead-letter job.
          if (r === 'dead' && job.kind === 'profile_import.process' && typeof job.payload.importId === 'string') {
            await failProfileImport(ctx, job.payload.importId);
          }
          ctx.log[r === 'dead' ? 'error' : 'warn']({ job: job.id, kind: job.kind, attempts: job.attempts, err: e }, r === 'dead' ? 'job dead-lettered' : 'job failed, will retry');
        } finally {
          inFlight--;
        }
      })();
    }
  }
  while (inFlight > 0) await new Promise((r) => setTimeout(r, 100));
}

async function main() {
  const cfg = loadConfig();
  const ctx = createContext(cfg);
  const ac = new AbortController();
  const stop = () => { ctx.log.info('shutting down: finishing in-flight jobs'); ac.abort(); };
  process.on('SIGTERM', stop);
  process.on('SIGINT', stop);

  startScheduler(ctx, ac.signal);
  ctx.log.info({ workerId: cfg.workerId, provider: ctx.mail.name }, 'relay worker started');
  await Promise.all([
    runLane(ctx, 'realtime', cfg.concurrency.realtime, ac.signal),
    runLane(ctx, 'bulk', cfg.concurrency.bulk, ac.signal),
    runLane(ctx, 'maintenance', cfg.concurrency.maintenance, ac.signal),
  ]);
  await ctx.db.end();
}

main().catch((e) => { console.error(e); process.exit(1); });

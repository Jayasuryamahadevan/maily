/**
 * Worker entrypoint: lane pollers + scheduler, graceful shutdown on SIGTERM
 * (stop claiming, finish in-flight jobs, then exit — leases expire if we're killed).
 */
import { claim, complete, fail, heartbeat, redactError, LEASE_SECONDS, type Lane } from '@relay/db';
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
    try { jobs = await claim(ctx.db, lane, ctx.cfg.workerId, free, LEASE_SECONDS); } catch (e) { ctx.log.error({ err: redactError(e) }, 'claim failed'); await idle(); continue; }
    if (jobs.length === 0) { await idle(); continue; }
    for (const job of jobs) {
      inFlight++;
      const h = handlers[job.kind];
      const started = Date.now();
      // Lease heartbeat: renew every third of the lease while the handler runs. If renewal finds
      // the lease gone (reaped after a stall, re-claimed elsewhere), abort the handler's signal so
      // long-running handlers (campaign batches) stop, and don't complete/fail a job we no longer own.
      const lease = new AbortController();
      const beat = setInterval(() => {
        heartbeat(ctx.db, job, LEASE_SECONDS).then((held) => {
          if (!held && !lease.signal.aborted) {
            lease.abort();
            ctx.log.warn({ job: job.id, kind: job.kind }, 'job lease lost; stopping');
          }
        }).catch((e) => ctx.log.warn({ job: job.id, err: redactError(e) }, 'job lease heartbeat failed'));
      }, (LEASE_SECONDS * 1000) / 3);
      (async () => {
        try {
          if (!h) throw new Error(`No handler for job kind ${job.kind}`);
          await h(ctx, job, { signal: lease.signal });
          clearInterval(beat);
          // complete() is conditional on this lease; a stale worker cannot clobber a re-claimed job.
          if (!await complete(ctx.db, job)) ctx.log.warn({ job: job.id, kind: job.kind }, 'job finished after its lease was lost; result left to the current owner');
          else ctx.log.debug({ job: job.id, kind: job.kind, ms: Date.now() - started }, 'job done');
        } catch (e) {
          clearInterval(beat);
          const retryAfter = e instanceof ProviderError ? e.retryAfterMs : undefined;
          const r = await fail(ctx.db, job, e, retryAfter);
          // Queue retries protect against transient infrastructure faults. A CSV source is
          // sensitive contact data, though, so never leave it attached to a dead-letter job.
          if (r === 'dead' && job.kind === 'profile_import.process' && typeof job.payload.importId === 'string') {
            await failProfileImport(ctx, job.payload.importId);
          }
          // Errors can quote recipient addresses (SMTP replies, constraint details): redact them.
          ctx.log[r === 'dead' ? 'error' : 'warn']({ job: job.id, kind: job.kind, attempts: job.attempts, err: redactError(e) },
            r === 'dead' ? 'job dead-lettered' : r === 'stale' ? 'job failed after its lease was lost' : 'job failed, will retry');
        } finally {
          clearInterval(beat);
          inFlight--;
        }
      })().catch((e) => ctx.log.error({ job: job.id, err: redactError(e) }, 'job bookkeeping failed'));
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

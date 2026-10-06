/**
 * Graceful shutdown for the API process.
 *
 *   SIGTERM/SIGINT → /readyz answers 503 (state.draining) → wait `drainDelayMs` so the load
 *   balancer stops routing here → app.close(): stop accepting, finish in-flight requests, close
 *   pools → exit 0. If that takes longer than `timeoutMs`, remaining connections are destroyed
 *   and the process exits 1. A second signal exits immediately.
 *
 * Fatal process errors (uncaught exception, unhandled rejection) take the same drain path with
 * exit code 1, so the orchestrator restarts a process whose state can no longer be trusted.
 */
import type { FastifyInstance } from 'fastify';

export interface ShutdownOptions {
  drainDelayMs: number;
  timeoutMs: number;
  /** Extra resources to close after the HTTP server (e.g. the metrics listener). */
  closeExtra?: () => Promise<void>;
  exit?: (code: number) => void;
}

export interface DrainState { draining: boolean }

export function createShutdown(app: FastifyInstance, state: DrainState, o: ShutdownOptions) {
  const exit = o.exit ?? ((code: number) => process.exit(code));
  let started: Promise<void> | null = null;

  const shutdown = (reason: string, code = 0): Promise<void> => {
    if (started) {
      app.log.warn({ reason }, 'second shutdown request; exiting immediately');
      exit(code || 1);
      return started;
    }
    state.draining = true;
    app.log.info({ reason, drainDelayMs: o.drainDelayMs, timeoutMs: o.timeoutMs }, 'shutting down: draining');
    started = (async () => {
      const force = setTimeout(() => {
        app.log.error({ timeoutMs: o.timeoutMs }, 'shutdown timed out; closing remaining connections');
        try { app.server.closeAllConnections(); } catch { /* already closed */ }
        exit(1);
      }, o.drainDelayMs + o.timeoutMs);
      force.unref();
      try {
        if (o.drainDelayMs > 0) await new Promise((r) => setTimeout(r, o.drainDelayMs));
        await app.close();
        await o.closeExtra?.();
        app.log.info('shutdown complete');
        clearTimeout(force);
        exit(code);
      } catch (err) {
        app.log.error({ err }, 'shutdown failed');
        clearTimeout(force);
        exit(1);
      }
    })();
    return started;
  };

  return {
    shutdown,
    /** Installs signal and fatal-error handlers on `proc` (process by default). */
    install(proc: NodeJS.Process = process) {
      proc.on('SIGTERM', () => void shutdown('SIGTERM'));
      proc.on('SIGINT', () => void shutdown('SIGINT'));
      proc.on('uncaughtException', (err) => {
        app.log.fatal({ err }, 'uncaught exception');
        void shutdown('uncaughtException', 1);
      });
      proc.on('unhandledRejection', (err) => {
        app.log.fatal({ err }, 'unhandled promise rejection');
        void shutdown('unhandledRejection', 1);
      });
    },
  };
}

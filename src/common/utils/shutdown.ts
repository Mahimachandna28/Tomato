import { logger } from '../../config/logger';

type Step = () => Promise<unknown>;

const preSteps: Step[] = [];

/** Steps that must run before the process-level steps (e.g. close SSE streams, stop workers). */
export function onShutdown(step: Step): void {
  preSteps.push(step);
}

/**
 * Graceful shutdown on SIGTERM/SIGINT: stop accepting work, drain, then close
 * connections. A hard timeout guarantees the process exits.
 */
export function registerShutdown(name: string, steps: Step[], timeoutMs = 25_000): void {
  let shuttingDown = false;
  const handler = (signal: string) => {
    if (shuttingDown) return;
    shuttingDown = true;
    logger.info({ signal, process: name }, 'graceful shutdown started');
    const timer = setTimeout(() => {
      logger.error({ process: name }, 'graceful shutdown timed out, forcing exit');
      process.exit(1);
    }, timeoutMs);
    timer.unref();
    (async () => {
      for (const step of [...preSteps, ...steps]) {
        try {
          await step();
        } catch (err) {
          logger.warn({ err }, 'shutdown step failed');
        }
      }
      logger.info({ process: name }, 'graceful shutdown complete');
      process.exit(0);
    })().catch(() => process.exit(1));
  };
  process.on('SIGTERM', () => handler('SIGTERM'));
  process.on('SIGINT', () => handler('SIGINT'));
}

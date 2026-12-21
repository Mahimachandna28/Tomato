import { env } from '../../config/env';
import { logger } from '../../config/logger';

/**
 * Error monitoring hook. Plug Sentry/Datadog/etc. in by registering a
 * reporter; by default unexpected errors are logged and, when
 * ERROR_WEBHOOK_URL is configured, POSTed as JSON (fire-and-forget).
 */
export type ErrorReporter = (error: unknown, context: Record<string, unknown>) => void | Promise<void>;

const reporters: ErrorReporter[] = [];

export function registerErrorReporter(reporter: ErrorReporter): void {
  reporters.push(reporter);
}

if (env.ERROR_WEBHOOK_URL) {
  const url = env.ERROR_WEBHOOK_URL;
  registerErrorReporter(async (error, context) => {
    const err = error instanceof Error ? { name: error.name, message: error.message, stack: error.stack } : { error };
    await fetch(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ service: 'tomato-live', at: new Date().toISOString(), error: err, context }),
      signal: AbortSignal.timeout(3000),
    });
  });
}

export function reportError(error: unknown, context: Record<string, unknown> = {}): void {
  logger.error({ err: error, ...context }, 'unexpected error');
  for (const reporter of reporters) {
    Promise.resolve()
      .then(() => reporter(error, context))
      .catch((e: unknown) => logger.warn({ err: e }, 'error reporter failed'));
  }
}

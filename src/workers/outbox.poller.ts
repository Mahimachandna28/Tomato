import { logger } from '../config/logger';
import { relayOutboxOnce } from '../queues/outbox-relay';

/** Polls the outbox so work committed by any process is published even if the API's nudge was lost. */
export function startOutboxPoller(intervalMs: number): { stop: () => Promise<void> } {
  let stopped = false;
  let current: Promise<unknown> = Promise.resolve();
  const loop = async () => {
    while (!stopped) {
      current = relayOutboxOnce().catch((err: unknown) => logger.warn({ err }, 'outbox poll failed'));
      const published = (await current) as number | undefined;
      if (!published) await new Promise((r) => setTimeout(r, intervalMs));
    }
  };
  void loop();
  return {
    stop: async () => {
      stopped = true;
      await current;
    },
  };
}

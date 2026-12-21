import type { Worker } from 'bullmq';
import { env } from '../config/env';
import { createDispatchWorker } from './dispatch.worker';
import { startOutboxPoller } from './outbox.poller';

export interface RunningWorkers {
  workers: Worker[];
  close: () => Promise<void>;
}

/** Starts every background processor (used by src/worker.ts and by tests). */
export async function startWorkers(opts: { outboxPollMs?: number } = {}): Promise<RunningWorkers> {
  const dispatch = createDispatchWorker();
  const poller = startOutboxPoller(opts.outboxPollMs ?? env.OUTBOX_POLL_INTERVAL_MS);
  const workers: Worker[] = [dispatch];
  await Promise.all(workers.map((w) => w.waitUntilReady()));
  return {
    workers,
    close: async () => {
      await poller.stop();
      await Promise.all(workers.map((w) => w.close()));
    },
  };
}

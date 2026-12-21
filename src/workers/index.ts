import type { Worker } from 'bullmq';
import { env } from '../config/env';
import { createDispatchWorker } from './dispatch.worker';
import { createExpiryWorker } from './expiry.worker';
import { createMaintenanceWorker, scheduleMaintenance } from './maintenance.worker';
import { startOutboxPoller } from './outbox.poller';
import { registerTrackingSubscribers } from '../modules/tracking/tracking.service';

export interface RunningWorkers {
  workers: Worker[];
  close: () => Promise<void>;
}

/** Starts every background processor (used by src/worker.ts and by tests). */
export async function startWorkers(
  opts: { outboxPollMs?: number; maintenanceEveryMs?: number; maintenance?: boolean } = {},
): Promise<RunningWorkers> {
  // Dispatch/expiry events committed in the worker must reach SSE clients too.
  registerTrackingSubscribers();
  const workers: Worker[] = [createDispatchWorker(), createExpiryWorker()];
  if (opts.maintenance !== false) {
    await scheduleMaintenance(opts.maintenanceEveryMs ?? env.MAINTENANCE_INTERVAL_MS);
    workers.push(createMaintenanceWorker());
  }
  const poller = startOutboxPoller(opts.outboxPollMs ?? env.OUTBOX_POLL_INTERVAL_MS);
  await Promise.all(workers.map((w) => w.waitUntilReady()));
  return {
    workers,
    close: async () => {
      await poller.stop();
      await Promise.all(workers.map((w) => w.close()));
    },
  };
}

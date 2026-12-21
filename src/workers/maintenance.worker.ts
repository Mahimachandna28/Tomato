import { Worker } from 'bullmq';
import { env } from '../config/env';
import { createBullConnection } from '../database/redis';
import { expiryService } from '../modules/dispatch/expiry.service';
import { QUEUE } from '../queues/queue-names';
import { queues } from '../queues/queues';
import { attachFailureHandling } from './dead-letter';

/**
 * Periodic sweeps (offline riders, overdue offers, stuck READY orders,
 * gauges). A BullMQ job scheduler guarantees one tick per interval across
 * any number of worker processes.
 */
export async function scheduleMaintenance(everyMs = env.MAINTENANCE_INTERVAL_MS): Promise<void> {
  await queues
    .maintenance()
    .upsertJobScheduler(
      'maintenance-tick',
      { every: everyMs },
      { name: 'tick', opts: { removeOnComplete: true, removeOnFail: 100, attempts: 1 } },
    );
}

export function createMaintenanceWorker(): Worker {
  const worker = new Worker(QUEUE.maintenance, async () => expiryService.tick(), {
    connection: createBullConnection('worker:maintenance'),
    prefix: env.QUEUE_PREFIX,
    concurrency: 1,
  });
  attachFailureHandling(worker, QUEUE.maintenance);
  return worker;
}

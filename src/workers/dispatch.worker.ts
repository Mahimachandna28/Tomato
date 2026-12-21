import { Worker, type Job } from 'bullmq';
import { env } from '../config/env';
import { logger } from '../config/logger';
import { createBullConnection } from '../database/redis';
import { dispatchService } from '../modules/dispatch/dispatch.service';
import { QUEUE, type DispatchJobData } from '../queues/queue-names';
import { scheduleDispatchRetry } from '../queues/queues';
import { attachFailureHandling } from './dead-letter';

export async function processDispatchJob(job: Pick<Job<DispatchJobData>, 'data' | 'id'>): Promise<string> {
  const { orderId, trigger } = job.data;
  const result = await dispatchService.runDispatch(orderId);
  if (result.kind === 'no_candidates') {
    await scheduleDispatchRetry(orderId, result.retryInMs);
  }
  logger.debug({ orderId, trigger, jobId: job.id, result: result.kind }, 'dispatch run');
  return result.kind;
}

export function createDispatchWorker(concurrency = env.DISPATCH_WORKER_CONCURRENCY): Worker<DispatchJobData> {
  const worker = new Worker<DispatchJobData>(QUEUE.dispatch, processDispatchJob, {
    connection: createBullConnection('worker:dispatch'),
    prefix: env.QUEUE_PREFIX,
    concurrency,
    // Jobs held by a crashed worker are detected as stalled and re-queued.
    stalledInterval: 15_000,
    maxStalledCount: 3,
  });
  attachFailureHandling(worker, QUEUE.dispatch);
  return worker;
}

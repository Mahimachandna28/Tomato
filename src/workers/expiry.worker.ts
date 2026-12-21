import { DelayedError, Worker, type Job } from 'bullmq';
import { env } from '../config/env';
import { createBullConnection } from '../database/redis';
import { expiryService } from '../modules/dispatch/expiry.service';
import { QUEUE, type OfferExpiryJobData } from '../queues/queue-names';
import { attachFailureHandling } from './dead-letter';

/**
 * Fires ~30s after an offer is created. If the job runs early relative to the
 * database clock (clock skew between hosts), it is re-delayed for the
 * remaining time rather than trusting the worker's clock.
 */
export async function processExpiryJob(job: Job<OfferExpiryJobData>, token?: string): Promise<string> {
  const res = await expiryService.expireOffer(job.data.offerId);
  if (res.kind === 'not_due' && token) {
    await job.moveToDelayed(Date.now() + Math.ceil(res.remainingMs) + 25, token);
    throw new DelayedError();
  }
  return res.kind;
}

export function createExpiryWorker(): Worker<OfferExpiryJobData> {
  const worker = new Worker<OfferExpiryJobData>(QUEUE.offerExpiry, processExpiryJob, {
    connection: createBullConnection('worker:expiry'),
    prefix: env.QUEUE_PREFIX,
    concurrency: 16,
    stalledInterval: 15_000,
  });
  attachFailureHandling(worker, QUEUE.offerExpiry);
  return worker;
}

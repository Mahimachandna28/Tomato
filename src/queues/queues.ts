import { Queue, type JobsOptions } from 'bullmq';
import { env } from '../config/env';
import { logger } from '../config/logger';
import { createBullConnection, redis } from '../database/redis';
import { QUEUE, type DeadLetterJobData, type DispatchJobData, type OfferExpiryJobData } from './queue-names';

/**
 * Retries with exponential backoff for unexpected failures (DB/Redis blips).
 * Completed jobs are kept briefly so deterministic jobIds de-duplicate
 * re-publication of the same outbox row.
 */
export const DEFAULT_JOB_OPTIONS: JobsOptions = {
  attempts: 5,
  backoff: { type: 'exponential', delay: 500 },
  removeOnComplete: { age: 3600, count: 50_000 },
  removeOnFail: { age: 24 * 3600 },
};

let dispatchQueue: Queue<DispatchJobData> | undefined;
let expiryQueue: Queue<OfferExpiryJobData> | undefined;
let maintenanceQueue: Queue | undefined;
let deadLetterQueue: Queue<DeadLetterJobData> | undefined;

const make = <T>(name: string) =>
  new Queue<T>(name, {
    connection: createBullConnection(`queue:${name}`),
    prefix: env.QUEUE_PREFIX,
    defaultJobOptions: DEFAULT_JOB_OPTIONS,
  });

export const queues = {
  dispatch: () => (dispatchQueue ??= make<DispatchJobData>(QUEUE.dispatch)),
  offerExpiry: () => (expiryQueue ??= make<OfferExpiryJobData>(QUEUE.offerExpiry)),
  maintenance: () => (maintenanceQueue ??= make(QUEUE.maintenance)),
  deadLetter: () => (deadLetterQueue ??= make<DeadLetterJobData>(QUEUE.deadLetter)),
};

export async function closeQueues(): Promise<void> {
  await Promise.allSettled([
    dispatchQueue?.close(),
    expiryQueue?.close(),
    maintenanceQueue?.close(),
    deadLetterQueue?.close(),
  ]);
  dispatchQueue = expiryQueue = maintenanceQueue = deadLetterQueue = undefined;
}

/** BullMQ job ids may not contain ':'. */
const safeId = (s: string) => s.replace(/:/g, '_');

/**
 * Enqueue a dispatch run. Handlers are idempotent (they re-check state under
 * row locks), so duplicates are harmless; jobId only trims redundant work.
 */
export async function enqueueDispatch(
  data: DispatchJobData,
  opts: { jobId?: string; delayMs?: number; priority?: number } = {},
): Promise<void> {
  await queues.dispatch().add('dispatch-order', data, {
    jobId: safeId(opts.jobId ?? `${data.trigger}-${data.orderId}-${Date.now()}`),
    delay: opts.delayMs,
    priority: opts.priority,
  });
}

/**
 * Schedules at most one pending no-rider retry per order (Redis SET NX), so
 * multiple triggers cannot fan out into parallel retry chains.
 */
export async function scheduleDispatchRetry(orderId: string, delayMs: number): Promise<boolean> {
  const guard = `tl:dispatch:retry:${orderId}`;
  const ok = await redis.set(guard, '1', 'PX', Math.max(100, delayMs - 50), 'NX');
  if (ok !== 'OK') return false;
  await enqueueDispatch(
    { orderId, trigger: 'retry' },
    { jobId: `retry-${orderId}-${Date.now()}`, delayMs, priority: 1 },
  );
  return true;
}

export async function scheduleOfferExpiry(data: OfferExpiryJobData, delayMs: number): Promise<void> {
  await queues.offerExpiry().add('expire-offer', data, {
    jobId: safeId(`expire-${data.offerId}`),
    delay: Math.max(0, delayMs),
  });
}

export async function cancelOfferExpiry(offerId: string): Promise<void> {
  try {
    const job = await queues.offerExpiry().getJob(safeId(`expire-${offerId}`));
    if (job && (await job.isDelayed())) await job.remove();
  } catch (err) {
    // Best effort: a leftover expiry job is a no-op for a non-PENDING offer.
    logger.debug({ err, offerId }, 'could not remove expiry job');
  }
}

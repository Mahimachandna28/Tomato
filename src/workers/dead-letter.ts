import type { Job, Worker } from 'bullmq';
import { logger } from '../config/logger';
import { reportError } from '../common/errors/error-reporter';
import { metrics } from '../common/utils/metrics';
import { queues } from '../queues/queues';

/**
 * Failure accounting + dead-letter handling. Every failed attempt is counted;
 * once a job exhausts its retries it is copied to the dead-letter queue with
 * its payload and last error for inspection/replay.
 */
export function attachFailureHandling(worker: Worker, queueName: string): void {
  worker.on('failed', (job: Job | undefined, err: Error) => {
    if (!job) return;
    const maxAttempts = job.opts.attempts ?? 1;
    const final = job.attemptsMade >= maxAttempts;
    metrics.queueFailures.inc({ queue: queueName, final: String(final) });
    if (!final) {
      logger.warn(
        { queue: queueName, jobId: job.id, attempt: job.attemptsMade, err: err.message },
        'job failed, will retry',
      );
      return;
    }
    metrics.deadLettered.inc({ queue: queueName });
    reportError(err, { queue: queueName, jobId: job.id, data: job.data });
    queues
      .deadLetter()
      .add(
        'dead-letter',
        {
          queue: queueName,
          jobId: job.id,
          name: job.name,
          data: job.data,
          error: err.message,
          attemptsMade: job.attemptsMade,
          failedAt: new Date().toISOString(),
        },
        { removeOnComplete: false, removeOnFail: false, attempts: 1 },
      )
      .catch((e: unknown) => logger.error({ err: e }, 'failed to write dead-letter job'));
  });
  worker.on('error', (err) => logger.error({ err, queue: queueName }, 'worker error'));
}

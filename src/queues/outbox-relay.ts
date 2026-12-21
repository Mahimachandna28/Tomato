import { logger } from '../config/logger';
import { metrics } from '../common/utils/metrics';
import { prisma } from '../database/prisma';
import { enqueueDispatch } from './queues';

interface OutboxRow {
  id: bigint;
  event_type: string;
  aggregate_id: string;
  attempts: number;
}

const MAX_ATTEMPTS = 10;

async function publish(row: OutboxRow): Promise<void> {
  switch (row.event_type) {
    case 'order.ready':
      // jobId derived from the outbox row id: re-publishing the same row
      // (e.g. crash after enqueue but before commit) cannot create a second job.
      await enqueueDispatch(
        { orderId: row.aggregate_id, trigger: 'ready' },
        { jobId: `outbox-${row.id}`, priority: 2 },
      );
      return;
    default:
      logger.warn({ eventType: row.event_type, id: row.id.toString() }, 'unknown outbox event type, skipping');
  }
}

/**
 * Relays PENDING outbox rows to BullMQ. FOR UPDATE SKIP LOCKED lets any
 * number of relays (API nudges + worker poll loop) run concurrently without
 * publishing the same row twice in parallel.
 */
export async function relayOutboxOnce(limit = 200): Promise<number> {
  return prisma.$transaction(
    async (tx) => {
      const rows = await tx.$queryRaw<OutboxRow[]>`
        SELECT id, event_type, aggregate_id, attempts
          FROM outbox_events
         WHERE status = 'PENDING' AND available_at <= now()
         ORDER BY id
         LIMIT ${limit}
         FOR UPDATE SKIP LOCKED`;
      if (rows.length === 0) return 0;
      const published: bigint[] = [];
      for (const row of rows) {
        try {
          await publish(row);
          published.push(row.id);
        } catch (err) {
          const attempts = row.attempts + 1;
          const backoffMs = Math.min(60_000, 500 * 2 ** row.attempts);
          await tx.$executeRaw`
            UPDATE outbox_events
               SET attempts = ${attempts},
                   last_error = ${err instanceof Error ? err.message : String(err)},
                   available_at = now() + make_interval(secs => ${backoffMs / 1000}),
                   status = CASE WHEN ${attempts} >= ${MAX_ATTEMPTS} THEN 'FAILED'::"OutboxStatus" ELSE status END,
                   updated_at = now()
             WHERE id = ${row.id}`;
          logger.warn({ err, outboxId: row.id.toString() }, 'outbox publish failed');
        }
      }
      if (published.length > 0) {
        await tx.$executeRaw`
          UPDATE outbox_events SET status = 'PUBLISHED', published_at = now(), updated_at = now()
           WHERE id = ANY(${published}::bigint[])`;
        metrics.outboxPublished.inc(published.length);
      }
      return published.length;
    },
    { timeout: 30_000 },
  );
}

/** Coalescing trigger used right after a commit that wrote outbox rows. */
let running = false;
let again = false;
export function kickOutboxRelay(): void {
  if (running) {
    again = true;
    return;
  }
  running = true;
  (async () => {
    do {
      again = false;
      await relayOutboxOnce();
    } while (again);
  })()
    .catch((err: unknown) => logger.warn({ err }, 'outbox relay kick failed (worker poll will retry)'))
    .finally(() => {
      running = false;
    });
}

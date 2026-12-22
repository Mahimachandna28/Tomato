import { coordinator } from './dispatch/coordinator';
import { loadConfig, type DispatchJob, type Env } from './env';
import { createApp } from './http/app';
import { unwrap } from './http/errors';
import { log } from './lib/log';

export { DispatchCoordinator } from './dispatch/coordinator';

const app = createApp();

export default {
  fetch: app.fetch,

  /**
   * Dispatch queue consumer. Jobs are idempotent: the coordinator re-checks
   * state under its lock, so a duplicate message finds the live offer or the
   * assignment and does nothing. Redeliveries of an already handled job_id are
   * acknowledged without work. "No rider yet" schedules a delayed retry with
   * backoff (2, 4, 8, 16, 30 s ...); after DISPATCH_MAX_QUEUE_RETRIES the
   * per-minute cron keeps trying.
   */
  async queue(batch: MessageBatch<DispatchJob>, env: Env): Promise<void> {
    const conf = loadConfig(env);
    for (const msg of batch.messages) {
      const job = msg.body;
      try {
        const seen = await env.DB.prepare('SELECT 1 AS x FROM processed_messages WHERE id = ?')
          .bind(job.job_id)
          .first();
        if (seen) {
          msg.ack();
          continue;
        }
        const result = unwrap(await coordinator(env).dispatch(job.order_id));
        if (result.kind === 'no_candidates' && job.attempt < conf.dispatchMaxQueueRetries) {
          await env.DISPATCH_QUEUE.send(
            { job_id: crypto.randomUUID(), order_id: job.order_id, trigger: 'retry', attempt: job.attempt + 1 },
            { delaySeconds: Math.min(30, 2 ** job.attempt) },
          );
        }
        await env.DB.prepare(
          "INSERT OR IGNORE INTO processed_messages (id, created_at) VALUES (?, CAST(unixepoch('subsec') * 1000 AS INTEGER))",
        )
          .bind(job.job_id)
          .run();
        log('info', 'dispatch job', {
          order_id: job.order_id,
          trigger: job.trigger,
          attempt: job.attempt,
          result: result.kind,
        });
        msg.ack();
      } catch (err) {
        log('error', 'dispatch job failed', { order_id: job.order_id, err: String(err) });
        msg.retry({ delaySeconds: 2 });
      }
    }
  },

  /** Cron (every minute): offline riders, overdue offers, stuck orders, housekeeping. */
  async scheduled(_event: ScheduledController, env: Env, ctx: ExecutionContext): Promise<void> {
    ctx.waitUntil(
      (async () => {
        unwrap(await coordinator(env).maintenance());
        await env.DB.prepare(
          "DELETE FROM processed_messages WHERE created_at < CAST(unixepoch('subsec') * 1000 AS INTEGER) - 86400000",
        ).run();
      })().catch((err: unknown) => log('error', 'scheduled maintenance failed', { err: String(err) })),
    );
  },
} satisfies ExportedHandler<Env, DispatchJob>;

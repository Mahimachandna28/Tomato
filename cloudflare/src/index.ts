import { coordinator } from './dispatch/coordinator';
import { AI_DAY_KEY_TTL_MS } from './support/quota';
import { loadConfig, type Config, type DispatchJob, type Env } from './env';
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
    // Messages are handled concurrently: the coordinator serializes the
    // mutations themselves, so overlapping the per-message I/O is safe and
    // keeps a burst of READY orders from queueing behind each other.
    await Promise.all(batch.messages.map((msg) => handleDispatchMessage(msg, env, conf)));
  },

  /** Cron (every minute): offline riders, overdue offers, stuck orders, housekeeping. */
  async scheduled(_event: ScheduledController, env: Env, ctx: ExecutionContext): Promise<void> {
    ctx.waitUntil(
      (async () => {
        unwrap(await coordinator(env).maintenance());
        await env.DB.prepare(
          "DELETE FROM processed_messages WHERE created_at < CAST(unixepoch('subsec') * 1000 AS INTEGER) - 86400000",
        ).run();
        // Strict rate-limit windows older than an hour (table from migration 0008); the AI
        // provider's per-day call counters are kept for three days.
        await env.DB.prepare(
          "DELETE FROM rate_limit_windows WHERE window_start < ? AND (key NOT LIKE 'ai_day:%' OR window_start < ?)",
        )
          .bind(Date.now() - 3_600_000, Date.now() - AI_DAY_KEY_TTL_MS)
          .run()
          .catch(() => undefined);
      })().catch((err: unknown) => log('error', 'scheduled maintenance failed', { err: String(err) })),
    );
  },
} satisfies ExportedHandler<Env, DispatchJob>;

async function handleDispatchMessage(msg: Message<DispatchJob>, env: Env, conf: Config): Promise<void> {
  const job = msg.body;
  try {
    const seen = await env.DB.prepare('SELECT 1 AS x FROM processed_messages WHERE id = ?').bind(job.job_id).first();
    if (seen) {
      msg.ack();
      return;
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

import { DurableObject } from 'cloudflare:workers';
import type { AuthContext } from '../../../src/common/types/auth';
import type { UpdateStatusInput } from '../../../src/modules/orders/orders.schemas';
import type { WebhookEvent } from '../../../src/modules/payments/payments.schemas';
import { loadConfig, type DispatchJob, type Env } from '../env';
import { capture, type Result } from '../http/errors';
import { log } from '../lib/log';
import { KeyedLock } from './keyed-lock';
import {
  acceptOffer,
  applyPaymentEvent,
  dispatchOrder,
  expireAndRequeue,
  goOffline,
  maintain,
  nextOfferExpiry,
  rejectOffer,
  transition,
  type DispatchResult,
  type OpsCtx,
} from './operations';

/**
 * DispatchCoordinator: the single writer for dispatch state.
 *
 * Cloudflare runs exactly one instance of a Durable Object id worldwide, and
 * all Workers reach it by name. Every mutation of orders, offers, assignments
 * and rider capacity runs here under keyed locks (see KeyedLock): an operation
 * holds its order's key and, if it changes a rider's capacity, that rider's
 * key, so conflicting operations run one after another even across their
 * awaits on D1, while operations on other orders and riders run alongside.
 * The offer-expiry alarm and the cron sweep take the lock exclusively. This
 * replaces PostgreSQL's `SELECT ... FOR UPDATE` row locks.
 *
 * Offer expiry: the object keeps one alarm at the earliest PENDING offer's
 * deadline (+250 ms). When it fires, overdue offers are expired by the D1
 * clock and the orders are queued; the queue consumer offers each one to the
 * next nearest rider. Dispatch runs in the queue consumer; only when the
 * queue refuses messages (for example its daily limit) does the coordinator
 * dispatch directly, under the same lock (see directDispatch).
 */
export class DispatchCoordinator extends DurableObject<Env> {
  private readonly lock = new KeyedLock();
  /** In-memory copy of the alarm time, so concurrent operations never race on get/setAlarm. */
  private alarmAt: number | null | undefined;

  private ops(onOffer: (expiresAt: number) => void): OpsCtx {
    const conf = loadConfig(this.env);
    return {
      db: this.env.DB,
      conf,
      offerCreated: onOffer,
      enqueue: async (job, delaySeconds) => {
        const msg: DispatchJob = {
          job_id: crypto.randomUUID(),
          attempt: job.attempt ?? 1,
          order_id: job.order_id,
          trigger: job.trigger,
        };
        if (conf.dispatchUseQueue && Date.now() >= this.queueDownUntil) {
          try {
            await this.env.DISPATCH_QUEUE.send(msg, delaySeconds ? { delaySeconds } : undefined);
            return;
          } catch (err) {
            // e.g. the Queues free-tier daily write limit: skip the queue for a while.
            this.queueDownUntil = Date.now() + QUEUE_BYPASS_MS;
            log('warn', 'queue send failed; dispatching directly', { order_id: job.order_id, err: String(err) });
          }
        }
        this.ctx.waitUntil(this.directDispatch(msg, delaySeconds ?? 0));
      },
    };
  }

  private marked = false;
  /** Until this time the queue is skipped and dispatch runs here directly (queue unavailable). */
  queueDownUntil = 0;

  /**
   * Fallback when the queue refuses messages: the same dispatch the queue
   * consumer runs, under the same order lock, started after the current
   * operation releases its locks, with the consumer's retry schedule when no
   * rider is free (2, 4, 8, 16, 30 s ... up to DISPATCH_MAX_QUEUE_RETRIES;
   * after that the per-minute cron sweep keeps trying).
   */
  private readonly directInFlight = new Set<string>();

  private async directDispatch(job: DispatchJob, delaySeconds: number): Promise<void> {
    // One retry loop per order: the cron sweep re-triggers stuck orders every minute.
    if (this.directInFlight.has(job.order_id)) return;
    this.directInFlight.add(job.order_id);
    const max = loadConfig(this.env).dispatchMaxQueueRetries;
    let attempt = job.attempt;
    let wait = delaySeconds;
    try {
      for (;;) {
        if (wait > 0) await new Promise((r) => setTimeout(r, wait * 1000));
        const res = await this.dispatch(job.order_id);
        const kind = res.ok ? res.value.kind : 'error';
        log('info', 'dispatch job (direct, queue unavailable)', {
          order_id: job.order_id,
          trigger: job.trigger,
          attempt,
          result: kind,
          queue: loadConfig(this.env).dispatchUseQueue ? 'unavailable' : 'disabled',
        });
        if (kind !== 'no_candidates' || attempt >= max) return;
        wait = Math.min(30, 2 ** attempt);
        attempt++;
      }
    } catch (err) {
      log('error', 'direct dispatch failed; cron recovery will retry', { order_id: job.order_id, err: String(err) });
    } finally {
      this.directInFlight.delete(job.order_id);
    }
  }

  /**
   * Runs an operation under keyed locks (`keys`) or alone (`'exclusive'`).
   * Each operation's D1 writes are one compare-and-set batch; the locks make
   * the read-decide-write sequence before it race-free per order and per
   * rider. New offers report their deadline through `offerCreated` and move
   * the alarm earlier without a D1 query; `recomputeAlarm` re-reads it (alarm
   * and cron only).
   */
  private async locked<T>(
    keys: readonly string[] | 'exclusive',
    fn: (ops: OpsCtx) => Promise<T>,
    recomputeAlarm = false,
  ): Promise<Result<T>> {
    const body = async () => {
      if (!this.marked) {
        // Marks this instance as the live coordinator (see alarm()).
        this.marked = true;
        await this.ctx.storage.put('coordinator', COORDINATOR_NAME);
      }
      let earliest: number | null = null;
      const ops = this.ops((at) => (earliest = earliest === null ? at : Math.min(earliest, at)));
      try {
        return await capture(() => fn(ops));
      } finally {
        await (recomputeAlarm ? this.recomputeAlarm() : this.alarmNoLaterThan(earliest)).catch((err: unknown) =>
          log('warn', 'alarm scheduling failed', { err: String(err) }),
        );
      }
    };
    return keys === 'exclusive' ? this.lock.exclusive(body) : this.lock.withKeys(keys, body);
  }

  private async alarmNoLaterThan(deadline: number | null): Promise<void> {
    if (deadline === null) return;
    if (this.alarmAt === undefined) this.alarmAt = await this.ctx.storage.getAlarm();
    const at = Math.max(deadline + 250, Date.now() + 250);
    const current = this.alarmAt;
    if (current === null || current > at || current < Date.now()) {
      this.alarmAt = at; // set before awaiting, so a concurrent caller sees it
      await this.ctx.storage.setAlarm(at);
    }
  }

  private async recomputeAlarm(): Promise<void> {
    const next = await nextOfferExpiry(this.env.DB);
    if (next === null) {
      this.alarmAt = null;
      await this.ctx.storage.deleteAlarm();
      return;
    }
    const at = Math.max(next + 250, Date.now() + 250);
    this.alarmAt = at;
    await this.ctx.storage.setAlarm(at);
  }

  /** The rider an order is assigned to now (read without a lock; re-checked under it). */
  private async assignedRider(orderId: string): Promise<string | null> {
    const row = await this.env.DB.prepare('SELECT assigned_rider_id AS r FROM orders WHERE id = ?')
      .bind(orderId)
      .first<{ r: string | null }>();
    return row?.r ?? null;
  }

  /** The offer's order and rider (immutable once written), for choosing lock keys. */
  private async offerKeys(offerId: string, riderId: string): Promise<string[]> {
    const row = await this.env.DB.prepare('SELECT order_id, rider_id FROM delivery_offers WHERE id = ?')
      .bind(offerId)
      .first<{ order_id: string; rider_id: string }>();
    return row ? [`order:${row.order_id}`, `rider:${row.rider_id}`] : [`rider:${riderId}`];
  }

  // ------------------------------------------------------------ RPC methods

  /**
   * Status change. Locks the order and, when it has one, its rider (DELIVERED
   * and CANCELLED release the rider's capacity). Only an accept, which holds
   * the order's key, assigns a rider, so the assignment read under the lock is
   * stable; if it moved since the unlocked read, the keys are taken again.
   */
  async transition(ctx: AuthContext, orderId: string, input: UpdateStatusInput) {
    for (let attempt = 0; ; attempt++) {
      const rider = await this.assignedRider(orderId);
      const keys = rider ? [`order:${orderId}`, `rider:${rider}`] : [`order:${orderId}`];
      let moved = false;
      const res = await this.locked(keys, async (ops) => {
        if ((await this.assignedRider(orderId)) !== rider && attempt < 5) {
          moved = true;
          return null;
        }
        return transition(ops, ctx, orderId, input);
      });
      if (!moved) return res as Result<Awaited<ReturnType<typeof transition>>>;
    }
  }

  dispatch(orderId: string): Promise<Result<DispatchResult>> {
    return this.locked([`order:${orderId}`], (ops) => dispatchOrder(ops, orderId));
  }

  async accept(ctx: AuthContext, riderId: string, offerId: string) {
    const keys = await this.offerKeys(offerId, riderId);
    return this.locked(keys, (ops) => acceptOffer(ops, ctx, riderId, offerId));
  }

  async reject(ctx: AuthContext, riderId: string, offerId: string, reason?: string) {
    const keys = await this.offerKeys(offerId, riderId);
    return this.locked(keys, (ops) => rejectOffer(ops, ctx, riderId, offerId, reason));
  }

  applyPayment(event: WebhookEvent, signatureTimestamp: number) {
    return this.locked([`order:${event.data.order_id.toLowerCase()}`, `payment_event:${event.id}`], (ops) =>
      applyPaymentEvent(ops, event, signatureTimestamp),
    );
  }

  /** A rider goes offline from the app: cancels their pending offers and re-dispatches them. */
  goOffline(riderId: string) {
    return this.locked('exclusive', (ops) => goOffline(ops, riderId), true);
  }

  /** Cron (every minute): offline riders, overdue offers, stuck READY orders (re-queued, not dispatched here). */
  maintenance() {
    return this.locked(
      'exclusive',
      async (ops) => {
        const summary = await maintain(ops);
        if (summary.riders_offline || summary.offers_expired || summary.requeued.length) {
          log('info', 'maintenance', summary);
        }
        return summary;
      },
      true,
    );
  }

  ping(): string {
    return 'ok';
  }

  /** One D1 round trip from this object, in ms (the cost every locked query pays). */
  async probe(): Promise<number> {
    const t = Date.now();
    await this.env.DB.prepare('SELECT 1 AS ok').first();
    return Date.now() - t;
  }

  /** Exact 30 s expiry: expire overdue offers and queue each order for the next rider. */
  async alarm(): Promise<void> {
    // A coordinator instance that was replaced (renamed) keeps any alarm it
    // had set. It never receives RPCs any more, so it never stored the live
    // marker: let that alarm lapse instead of running a second writer.
    if ((await this.ctx.storage.get('coordinator')) !== COORDINATOR_NAME) return;
    this.alarmAt = null; // this alarm has fired
    await this.locked(
      'exclusive',
      async (ops) => {
        const orders = await expireAndRequeue(ops);
        if (orders.length) log('info', 'offers expired; orders queued for the next rider', { orders });
      },
      true,
    );
  }
}

/**
 * The coordinator's name. Changing it creates a fresh instance (and leaves the
 * old one idle); "-enam" is the instance created next to the D1 primary.
 */
export const COORDINATOR_NAME = 'global-enam';

/** How long the queue is bypassed after a failed send before it is tried again. */
export const QUEUE_BYPASS_MS = 60_000;

/**
 * The coordinator stub every Worker invocation uses. The location hint places
 * the object, when first created, in the same region as the D1 primary (ENAM),
 * so the queries it makes while holding its lock are short round trips.
 */
export function coordinator(env: Env): DurableObjectStub<DispatchCoordinator> {
  return env.COORDINATOR.get(env.COORDINATOR.idFromName(COORDINATOR_NAME), { locationHint: 'enam' });
}

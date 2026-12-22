import { DurableObject } from 'cloudflare:workers';
import type { AuthContext } from '../../../src/common/types/auth';
import type { UpdateStatusInput } from '../../../src/modules/orders/orders.schemas';
import type { WebhookEvent } from '../../../src/modules/payments/payments.schemas';
import { loadConfig, type DispatchJob, type Env } from '../env';
import { capture, type Result } from '../http/errors';
import { log } from '../lib/log';
import {
  acceptOffer,
  applyPaymentEvent,
  dispatchOrder,
  expireOverdue,
  nextOfferExpiry,
  rejectOffer,
  stuckOrders,
  sweepOfflineRiders,
  transition,
  type DispatchResult,
  type OpsCtx,
} from './operations';

/**
 * DispatchCoordinator: the single writer for dispatch state.
 *
 * Cloudflare runs exactly one instance of a Durable Object id worldwide, and
 * all Workers reach it by name ("global"). Every mutation of orders, offers,
 * assignments and rider capacity goes through `exclusive()`, a promise-chain
 * lock inside that instance, so mutations run strictly one after another even
 * across their awaits on D1. That is what replaces PostgreSQL's
 * `SELECT ... FOR UPDATE` row locks.
 *
 * Offer expiry: the object keeps one alarm at the earliest PENDING offer's
 * deadline (+250 ms). When it fires, overdue offers are expired by the D1
 * clock and the orders are re-dispatched to the next nearest rider.
 */
export class DispatchCoordinator extends DurableObject<Env> {
  private chain: Promise<unknown> = Promise.resolve();

  private exclusive<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.chain.then(fn, fn);
    this.chain = run.catch(() => undefined);
    return run;
  }

  private ops(): OpsCtx {
    const conf = loadConfig(this.env);
    return {
      db: this.env.DB,
      conf,
      enqueue: async (job, delaySeconds) => {
        const msg: DispatchJob = {
          job_id: crypto.randomUUID(),
          attempt: job.attempt ?? 1,
          order_id: job.order_id,
          trigger: job.trigger,
        };
        try {
          await this.env.DISPATCH_QUEUE.send(msg, delaySeconds ? { delaySeconds } : undefined);
        } catch (err) {
          // The cron recovery sweep re-dispatches READY orders without a live offer.
          log('warn', 'queue send failed; cron recovery will pick the order up', {
            order_id: job.order_id,
            err: String(err),
          });
        }
      },
    };
  }

  /** Runs a locked operation, then keeps the expiry alarm in step with the earliest pending offer. */
  private async locked<T>(fn: (ops: OpsCtx) => Promise<T>): Promise<Result<T>> {
    return this.exclusive(async () => {
      const ops = this.ops();
      try {
        return await capture(() => fn(ops));
      } finally {
        await this.scheduleAlarm().catch((err: unknown) =>
          log('warn', 'alarm scheduling failed', { err: String(err) }),
        );
      }
    });
  }

  private async scheduleAlarm(): Promise<void> {
    const next = await nextOfferExpiry(this.env.DB);
    if (next === null) return;
    const at = Math.max(next + 250, Date.now() + 250);
    const current = await this.ctx.storage.getAlarm();
    if (current === null || current > at || current < Date.now()) await this.ctx.storage.setAlarm(at);
  }

  // ------------------------------------------------------------ RPC methods

  transition(ctx: AuthContext, orderId: string, input: UpdateStatusInput) {
    return this.locked((ops) => transition(ops, ctx, orderId, input));
  }

  dispatch(orderId: string): Promise<Result<DispatchResult>> {
    return this.locked((ops) => dispatchOrder(ops, orderId));
  }

  accept(ctx: AuthContext, riderId: string, offerId: string) {
    return this.locked((ops) => acceptOffer(ops, ctx, riderId, offerId));
  }

  reject(ctx: AuthContext, riderId: string, offerId: string, reason?: string) {
    return this.locked((ops) => rejectOffer(ops, ctx, riderId, offerId, reason));
  }

  applyPayment(event: WebhookEvent, signatureTimestamp: number) {
    return this.locked((ops) => applyPaymentEvent(ops, event, signatureTimestamp));
  }

  /** Cron (every minute): offline riders, overdue offers, stuck READY orders. */
  maintenance() {
    return this.locked(async (ops) => {
      const offline = await sweepOfflineRiders(ops);
      const expired = await expireOverdue(ops);
      const redo = new Set([...offline.orders, ...expired, ...(await stuckOrders(ops))]);
      const results: Record<string, string> = {};
      for (const orderId of redo) results[orderId] = (await dispatchOrder(ops, orderId)).kind;
      const summary = { riders_offline: offline.riders.length, offers_expired: expired.length, redispatched: results };
      if (offline.riders.length || expired.length || redo.size) log('info', 'maintenance', summary);
      return summary;
    });
  }

  ping(): string {
    return 'ok';
  }

  /** Exact 30 s expiry: expire overdue offers and offer each order to the next rider. */
  async alarm(): Promise<void> {
    await this.locked(async (ops) => {
      const orders = await expireOverdue(ops);
      for (const orderId of orders) {
        const r = await dispatchOrder(ops, orderId);
        log('info', 'offer expired; re-dispatched', { order_id: orderId, result: r.kind });
      }
    });
  }
}

/** The coordinator stub every Worker invocation uses. */
export function coordinator(env: Env): DurableObjectStub<DispatchCoordinator> {
  return env.COORDINATOR.get(env.COORDINATOR.idFromName('global'));
}

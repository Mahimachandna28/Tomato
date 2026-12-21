import { logger } from '../../config/logger';
import { eventBus, type OrderEventMessage } from '../../common/utils/event-bus';
import { metrics } from '../../common/utils/metrics';
import { prisma, withTransaction } from '../../database/prisma';
import { redis } from '../../database/redis';
import { enqueueDispatch } from '../../queues/queues';
import { recordOrderEvent } from '../orders/order-events';
import { ordersRepository } from '../orders/orders.repository';
import { locationStore } from '../riders/location.store';
import { ridersService } from '../riders/riders.service';

export type ExpireResult =
  { kind: 'expired'; orderId: string } | { kind: 'not_due'; remainingMs: number } | { kind: 'closed' };

/**
 * Closes one PENDING offer (expired by the DB clock, or cancelled because the
 * rider went offline). Lock order: order row -> offer row, as everywhere.
 */
async function closePendingOffer(offerId: string, mode: 'expire' | 'rider_offline'): Promise<ExpireResult> {
  const events: OrderEventMessage[] = [];
  const res = await withTransaction<ExpireResult>(async (tx) => {
    events.length = 0;
    const pre = await tx.deliveryOffer.findUnique({ where: { id: offerId }, select: { orderId: true } });
    if (!pre) return { kind: 'closed' };
    const order = await ordersRepository.lockById(tx, pre.orderId);
    const updated =
      mode === 'expire'
        ? await tx.$queryRaw<{ id: string }[]>`
            UPDATE delivery_offers
               SET status = 'EXPIRED', responded_at = clock_timestamp(), response_reason = 'expired', updated_at = now()
             WHERE id = ${offerId}::uuid AND status = 'PENDING' AND expires_at <= clock_timestamp()
            RETURNING id`
        : await tx.$queryRaw<{ id: string }[]>`
            UPDATE delivery_offers
               SET status = 'CANCELLED', responded_at = clock_timestamp(), response_reason = 'rider_offline', updated_at = now()
             WHERE id = ${offerId}::uuid AND status = 'PENDING'
            RETURNING id`;
    if (updated.length === 0) {
      const rows = await tx.$queryRaw<{ status: string; remaining_ms: number }[]>`
        SELECT status, (EXTRACT(EPOCH FROM (expires_at - clock_timestamp())) * 1000)::float8 AS remaining_ms
          FROM delivery_offers WHERE id = ${offerId}::uuid`;
      const row = rows[0];
      if (row && row.status === 'PENDING') return { kind: 'not_due', remainingMs: Math.max(0, row.remaining_ms) };
      return { kind: 'closed' };
    }
    if (order && order.status === 'READY' && !order.assigned_rider_id) {
      await tx.order.update({ where: { id: order.id }, data: { dispatchStatus: 'SEARCHING' } });
    }
    events.push(
      await recordOrderEvent(tx, {
        orderId: pre.orderId,
        type: mode === 'expire' ? 'dispatch.offer_expired' : 'dispatch.offer_cancelled',
        payload: { offer_id: offerId, reason: mode === 'expire' ? 'expired' : 'rider_offline' },
      }),
    );
    return { kind: 'expired', orderId: pre.orderId };
  });
  if (events.length > 0) eventBus.orderEvents.emit(events);
  if (res.kind === 'expired') {
    metrics.offerOutcomes.inc({ outcome: mode === 'expire' ? 'expired' : 'rider_offline' });
    await enqueueDispatch(
      { orderId: res.orderId, trigger: mode === 'expire' ? 'offer_expired' : 'rider_offline' },
      { jobId: `${mode}-${res.orderId}-${offerId}`, priority: 1 },
    );
  }
  return res;
}

export const expiryService = {
  /** Expires an offer if (and only if) PostgreSQL's clock says it is overdue, then re-dispatches. */
  expireOffer(offerId: string): Promise<ExpireResult> {
    return closePendingOffer(offerId, 'expire');
  },

  /** Stale offer cleanup: catches offers whose expiry job was lost (crash, Redis loss). */
  async expireOverdueOffers(limit = 500): Promise<number> {
    const rows = await prisma.$queryRaw<{ id: string }[]>`
      SELECT id FROM delivery_offers
       WHERE status = 'PENDING' AND expires_at <= clock_timestamp()
       ORDER BY expires_at LIMIT ${limit}`;
    let n = 0;
    for (const r of rows) {
      if ((await closePendingOffer(r.id, 'expire')).kind === 'expired') n++;
    }
    return n;
  },

  /** Offline riders cannot deliver: cancel their pending offers so orders move on immediately. */
  async sweepOfflineRiders(): Promise<{ offline: number; offersCancelled: number }> {
    const stale = await ridersService.markStaleRidersOffline();
    if (stale.length === 0) return { offline: 0, offersCancelled: 0 };
    const offers = await prisma.deliveryOffer.findMany({
      where: { riderId: { in: stale }, status: 'PENDING' },
      select: { id: true },
    });
    let cancelled = 0;
    for (const o of offers) {
      if ((await closePendingOffer(o.id, 'rider_offline')).kind === 'expired') cancelled++;
    }
    return { offline: stale.length, offersCancelled: cancelled };
  },

  /**
   * Dispatch recovery after crashes: READY, unassigned orders with no live
   * offer and no pending retry get a fresh dispatch job. Job ids are bucketed
   * per 15s so repeated sweeps do not pile up duplicates.
   */
  async recoverStuckOrders(minAgeSeconds = 10, limit = 500): Promise<number> {
    const rows = await prisma.$queryRaw<{ id: string }[]>`
      SELECT o.id FROM orders o
       WHERE o.status = 'READY' AND o.assigned_rider_id IS NULL
         AND o.ready_at < clock_timestamp() - make_interval(secs => ${minAgeSeconds})
         AND NOT EXISTS (SELECT 1 FROM delivery_offers d WHERE d.order_id = o.id AND d.status = 'PENDING')
       ORDER BY o.ready_at LIMIT ${limit}`;
    const bucket = Math.floor(Date.now() / 15_000);
    let n = 0;
    for (const r of rows) {
      if (await redis.exists(`tl:dispatch:retry:${r.id}`)) continue; // a retry is already scheduled
      await enqueueDispatch({ orderId: r.id, trigger: 'recovery' }, { jobId: `recovery-${r.id}-${bucket}` });
      n++;
    }
    return n;
  },

  async refreshGauges(): Promise<void> {
    const [online, util] = await Promise.all([
      locationStore.onlineCount(),
      prisma.$queryRaw<{ used: number | null; total: number | null }[]>`
        SELECT sum(active_count)::float8 AS used, sum(capacity)::float8 AS total FROM riders WHERE status = 'ONLINE'`,
    ]);
    metrics.ridersOnline.set(online);
    const u = util[0];
    metrics.capacityUtilization.set(u && u.total ? (u.used ?? 0) / u.total : 0);
  },

  /** One maintenance tick (scheduled every MAINTENANCE_INTERVAL_MS by the worker). */
  async tick(): Promise<Record<string, number>> {
    const offline = await this.sweepOfflineRiders();
    const expired = await this.expireOverdueOffers();
    const recovered = await this.recoverStuckOrders();
    await this.refreshGauges().catch((err: unknown) => logger.debug({ err }, 'gauge refresh failed'));
    const summary = {
      ridersOffline: offline.offline,
      offersCancelled: offline.offersCancelled,
      offersExpired: expired,
      ordersRecovered: recovered,
    };
    if (expired || recovered || offline.offline) logger.info(summary, 'maintenance tick');
    return summary;
  },
};

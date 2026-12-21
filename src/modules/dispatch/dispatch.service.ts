import { env } from '../../config/env';
import { logger } from '../../config/logger';
import { eventBus, type OrderEventMessage } from '../../common/utils/event-bus';
import { metrics } from '../../common/utils/metrics';
import { prisma, withTransaction } from '../../database/prisma';
import { redis } from '../../database/redis';
import { scheduleOfferExpiry } from '../../queues/queues';
import { recordOrderEvent } from '../orders/order-events';
import { ordersRepository } from '../orders/orders.repository';
import { selectCandidates } from './candidate-selector';
import { dispatchRepository } from './dispatch.repository';
import type { RankedCandidate } from './scoring';

export type DispatchResult =
  | { kind: 'offered'; offerId: string; riderId: string; expiresAt: Date; distanceKm: number }
  | { kind: 'order_missing' }
  | { kind: 'not_ready'; status: string }
  | { kind: 'already_assigned' }
  | { kind: 'offer_pending'; offerId: string }
  | { kind: 'no_candidates'; retryInMs: number };

type OfferAttempt =
  | { kind: 'offered'; offerId: string; expiresAt: Date; remainingMs: number; events: OrderEventMessage[] }
  | { kind: 'not_ready'; status: string }
  | { kind: 'already_assigned' }
  | { kind: 'offer_pending'; offerId: string }
  | { kind: 'rider_full' };

const REOFFER_COOLDOWN_SECONDS = 120;
const MAX_CANDIDATES_PER_RUN = 5;
const noRiderKey = (orderId: string) => `tl:dispatch:norider:${orderId}`;

export function retryDelayMs(consecutiveFailures: number): number {
  const exp = env.DISPATCH_RETRY_BASE_MS * 2 ** Math.max(0, consecutiveFailures - 1);
  const capped = Math.min(env.DISPATCH_RETRY_MAX_MS, exp);
  return Math.round(capped * (0.8 + Math.random() * 0.4)); // jitter
}

/**
 * Creates one offer for one rider. Serialization:
 *   1. order row FOR UPDATE  -> one dispatcher per order at a time
 *   2. overdue PENDING offers expired by the database clock
 *   3. partial unique index  -> at most one PENDING offer per order
 *   4. rider row FOR UPDATE  -> offers to a rider never exceed free capacity
 * Lock order is always order -> offer -> rider (same as acceptance).
 */
async function tryCreateOffer(orderId: string, cand: RankedCandidate, attempt: number): Promise<OfferAttempt> {
  const events: OrderEventMessage[] = [];
  const result = await withTransaction<OfferAttempt>(async (tx) => {
    events.length = 0;
    const order = await ordersRepository.lockById(tx, orderId);
    if (!order || order.status !== 'READY') return { kind: 'not_ready', status: order?.status ?? 'MISSING' };
    if (order.assigned_rider_id) return { kind: 'already_assigned' };

    const expired = await dispatchRepository.expireOverdueForOrder(tx, orderId);
    for (const e of expired) {
      events.push(await recordOrderEvent(tx, { orderId, type: 'dispatch.offer_expired', payload: { offer_id: e.id } }));
    }
    const live = await dispatchRepository.livePendingOffer(tx, orderId);
    if (live) return { kind: 'offer_pending', offerId: live.id };

    const load = await dispatchRepository.lockRiderLoad(tx, cand.riderId);
    if (!load || load.active_count + load.pending >= load.capacity) return { kind: 'rider_full' };

    const offer = await dispatchRepository.insertOffer(tx, {
      orderId,
      riderId: cand.riderId,
      ttlSeconds: env.OFFER_TTL_SECONDS,
      distanceKm: cand.distanceKm,
      score: cand.score,
      attempt,
      batchWithOrderId: cand.batchWithOrderId ?? null,
      surgeLevel: cand.surgeLevel ?? null,
    });
    await tx.order.update({
      where: { id: orderId },
      data: { dispatchStatus: 'OFFERED', dispatchAttempts: { increment: 1 } },
    });
    events.push(
      await recordOrderEvent(tx, {
        orderId,
        type: 'dispatch.offer_created',
        payload: {
          offer_id: offer.id,
          attempt,
          expires_at: offer.expires_at.toISOString(),
          distance_km: Number(cand.distanceKm.toFixed(3)),
          ...(cand.batchWithOrderId
            ? { batched: true, batch_with_order_id: cand.batchWithOrderId, detour_km: cand.detourKm ?? null }
            : {}),
          ...(cand.reasons.includes('surge') ? { surge: true, surge_level: cand.surgeLevel ?? null } : {}),
        },
      }),
    );
    return { kind: 'offered', offerId: offer.id, expiresAt: offer.expires_at, remainingMs: offer.remaining_ms, events };
  });
  if (events.length > 0) eventBus.orderEvents.emit(events);
  return result;
}

async function markNoRider(orderId: string): Promise<void> {
  const events: OrderEventMessage[] = [];
  await withTransaction(async (tx) => {
    events.length = 0;
    const order = await ordersRepository.lockById(tx, orderId);
    if (!order || order.status !== 'READY' || order.assigned_rider_id) return;
    const current = await tx.order.findUnique({ where: { id: orderId }, select: { dispatchStatus: true } });
    if (current?.dispatchStatus === 'NO_RIDER') return;
    await tx.order.update({ where: { id: orderId }, data: { dispatchStatus: 'NO_RIDER' } });
    events.push(await recordOrderEvent(tx, { orderId, type: 'dispatch.no_rider_available' }));
  });
  if (events.length > 0) eventBus.orderEvents.emit(events);
}

export const dispatchService = {
  /**
   * One dispatch run for an order. Idempotent and safe to execute
   * concurrently for the same order: every write re-checks state under the
   * order row lock, so duplicate jobs or workers can only produce no-ops.
   */
  async runDispatch(orderId: string): Promise<DispatchResult> {
    const order = await prisma.order.findUnique({
      where: { id: orderId },
      select: {
        status: true,
        assignedRiderId: true,
        readyAt: true,
        dispatchAttempts: true,
        deliveryLat: true,
        deliveryLng: true,
        restaurant: { select: { lat: true, lng: true } },
      },
    });
    if (!order) return { kind: 'order_missing' };
    if (order.status !== 'READY') return { kind: 'not_ready', status: order.status };
    if (order.assignedRiderId) return { kind: 'already_assigned' };
    const live = await dispatchRepository.livePendingOffer(prisma, orderId);
    if (live) return { kind: 'offer_pending', offerId: live.id };

    const excluded = await dispatchRepository.recentOfferees(orderId, REOFFER_COOLDOWN_SECONDS);
    const selection = await selectCandidates({
      orderId,
      pickup: order.restaurant,
      dropoff: { lat: order.deliveryLat, lng: order.deliveryLng },
      excluded,
    });

    for (const cand of selection.ranked.slice(0, MAX_CANDIDATES_PER_RUN)) {
      const res = await tryCreateOffer(orderId, cand, order.dispatchAttempts + 1);
      if (res.kind === 'rider_full') continue; // raced with another dispatcher for this rider
      if (res.kind === 'offered') {
        await redis.del(noRiderKey(orderId));
        try {
          await scheduleOfferExpiry({ offerId: res.offerId, orderId }, res.remainingMs + 25);
        } catch (err) {
          // The maintenance sweep expires overdue offers even if this job is lost.
          logger.warn({ err, offerId: res.offerId }, 'failed to schedule offer expiry');
        }
        if (order.readyAt && order.dispatchAttempts === 0) {
          metrics.dispatchLatency.observe((Date.now() - order.readyAt.getTime()) / 1000);
        }
        metrics.offersCreated.inc({ batched: cand.batchWithOrderId ? 'true' : 'false' });
        metrics.dispatchRuns.inc({ result: 'offered' });
        return {
          kind: 'offered',
          offerId: res.offerId,
          riderId: cand.riderId,
          expiresAt: res.expiresAt,
          distanceKm: cand.distanceKm,
        };
      }
      metrics.dispatchRuns.inc({ result: res.kind });
      return res;
    }

    const failures = await redis.incr(noRiderKey(orderId));
    await redis.pexpire(noRiderKey(orderId), 10 * 60_000);
    await markNoRider(orderId);
    metrics.dispatchRuns.inc({ result: 'no_candidates' });
    return { kind: 'no_candidates', retryInMs: retryDelayMs(failures) };
  },
};

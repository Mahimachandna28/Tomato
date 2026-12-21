import { randomUUID } from 'node:crypto';
import { AppError } from '../../common/errors/app-error';
import type { AuthContext } from '../../common/types/auth';
import { eventBus, type OrderEventMessage } from '../../common/utils/event-bus';
import { metrics } from '../../common/utils/metrics';
import { isUniqueViolation, prisma, withTransaction, type Tx } from '../../database/prisma';
import { cancelOfferExpiry, enqueueDispatch } from '../../queues/queues';
import type { DispatchJobData } from '../../queues/queue-names';
import { recordOrderEvent } from '../orders/order-events';
import { ordersRepository } from '../orders/orders.repository';
import { presentOrder } from '../orders/orders.presenter';
import { locationStore } from '../riders/location.store';
import { reserveRiderSlot } from '../riders/rider-capacity';

interface LockedOffer {
  id: string;
  status: 'PENDING' | 'ACCEPTED' | 'REJECTED' | 'EXPIRED' | 'CANCELLED';
  rider_id: string;
  order_id: string;
  batch_with_order_id: string | null;
  expired: boolean;
}

type AcceptOutcome =
  | { kind: 'accepted'; assignmentId: string; batchId: string | null; readyAt: Date | null }
  | { kind: 'already_accepted'; assignmentId: string | null }
  | { kind: 'not_found' }
  | { kind: 'not_pending'; status: string }
  | { kind: 'expired' }
  | { kind: 'order_not_ready'; status: string }
  | { kind: 'already_assigned' }
  | { kind: 'capacity' };

function assertRider(ctx: AuthContext, riderId: string): void {
  if (ctx.role !== 'rider' || ctx.actorId !== riderId) {
    throw AppError.forbidden('Riders can only act on their own offers', 'FORBIDDEN_OWNERSHIP');
  }
}

async function lockOffer(tx: Tx, offerId: string): Promise<LockedOffer | null> {
  const rows = await tx.$queryRaw<LockedOffer[]>`
    SELECT id, status, rider_id, order_id, batch_with_order_id, (expires_at <= clock_timestamp()) AS expired
      FROM delivery_offers WHERE id = ${offerId}::uuid FOR UPDATE`;
  return rows[0] ?? null;
}

async function closeOffer(tx: Tx, offerId: string, status: 'EXPIRED' | 'REJECTED' | 'CANCELLED', reason: string) {
  await tx.$executeRaw`
    UPDATE delivery_offers
       SET status = ${status}::"OfferStatus", responded_at = clock_timestamp(), response_reason = ${reason}, updated_at = now()
     WHERE id = ${offerId}::uuid AND status = 'PENDING'`;
}

/**
 * Joins a two-order batch when the offer was created for one and the rider's
 * other order is still compatible at acceptance time.
 */
async function resolveBatch(tx: Tx, riderId: string, otherOrderId: string | null): Promise<string | null> {
  if (!otherOrderId) return null;
  const other = await tx.riderAssignment.findFirst({
    where: { orderId: otherOrderId, riderId, status: 'ACTIVE' },
    include: { order: { select: { status: true, batchId: true } } },
  });
  if (!other || other.order.status !== 'READY' || other.order.batchId) return null;
  const batchId = randomUUID();
  await tx.order.update({ where: { id: otherOrderId }, data: { batchId } });
  await tx.riderAssignment.update({ where: { id: other.id }, data: { batchId } });
  return batchId;
}

async function redispatch(orderId: string, trigger: DispatchJobData['trigger'], suffix: string) {
  await enqueueDispatch({ orderId, trigger }, { jobId: `${trigger}-${orderId}-${suffix}`, priority: 1 });
}

export const offersService = {
  /** GET /api/riders/:id/offers — live (PENDING and not yet expired by the DB clock) offers. */
  async listForRider(ctx: AuthContext, riderId: string) {
    if (ctx.role !== 'admin') assertRider(ctx, riderId);
    const rows = await prisma.$queryRaw<
      {
        id: string;
        order_id: string;
        expires_at: Date;
        remaining_ms: number;
        distance_km: number | null;
        batch_with_order_id: string | null;
        total: number;
        restaurant_id: string;
        restaurant_name: string;
        restaurant_lat: number;
        restaurant_lng: number;
        delivery_lat: number;
        delivery_lng: number;
      }[]
    >`
      SELECT o.id, o.order_id, o.expires_at,
             (EXTRACT(EPOCH FROM (o.expires_at - clock_timestamp())) * 1000)::float8 AS remaining_ms,
             o.distance_km, o.batch_with_order_id,
             ord.total, ord.delivery_lat, ord.delivery_lng,
             r.id AS restaurant_id, r.name AS restaurant_name, r.lat AS restaurant_lat, r.lng AS restaurant_lng
        FROM delivery_offers o
        JOIN orders ord ON ord.id = o.order_id
        JOIN restaurants r ON r.id = ord.restaurant_id
       WHERE o.rider_id = ${riderId}::uuid
         AND o.status = 'PENDING'
         AND o.expires_at > clock_timestamp()
       ORDER BY o.created_at`;
    return {
      offers: rows.map((r) => ({
        offer_id: r.id,
        order_id: r.order_id,
        status: 'PENDING',
        expires_at: r.expires_at.toISOString(),
        expires_in_ms: Math.max(0, Math.round(r.remaining_ms)),
        distance_km: r.distance_km === null ? null : Number(r.distance_km.toFixed(3)),
        total: r.total,
        batch_with_order_id: r.batch_with_order_id,
        pickup: {
          restaurant_id: r.restaurant_id,
          name: r.restaurant_name,
          lat: r.restaurant_lat,
          lng: r.restaurant_lng,
        },
        dropoff: { lat: r.delivery_lat, lng: r.delivery_lng },
      })),
    };
  },

  /**
   * Atomic acceptance. In ONE transaction:
   *   lock order row -> lock offer row -> verify PENDING and not expired by
   *   clock_timestamp() -> verify order READY and unassigned -> conditional
   *   capacity reservation -> insert ACTIVE assignment (partial unique index)
   *   -> mark offer ACCEPTED and order assigned.
   * Any failed check commits only the offer's terminal status (or nothing).
   */
  async accept(ctx: AuthContext, riderId: string, offerId: string) {
    assertRider(ctx, riderId);
    const events: OrderEventMessage[] = [];
    let orderId = '';

    let outcome: AcceptOutcome;
    try {
      outcome = await withTransaction<AcceptOutcome>(async (tx) => {
        events.length = 0;
        const pre = await tx.deliveryOffer.findUnique({
          where: { id: offerId },
          select: { orderId: true, riderId: true },
        });
        if (!pre || pre.riderId !== riderId) return { kind: 'not_found' };
        orderId = pre.orderId;

        const order = await ordersRepository.lockById(tx, pre.orderId);
        const offer = await lockOffer(tx, offerId);
        if (!offer) return { kind: 'not_found' };

        if (offer.status === 'ACCEPTED') {
          const asg = await tx.riderAssignment.findUnique({ where: { offerId }, select: { id: true } });
          return { kind: 'already_accepted', assignmentId: asg?.id ?? null };
        }
        if (offer.status !== 'PENDING') return { kind: 'not_pending', status: offer.status };

        if (offer.expired) {
          // The database clock is the only authority: even if the expiry job
          // has not run yet, an overdue offer can never be accepted.
          await closeOffer(tx, offerId, 'EXPIRED', 'accepted_after_expiry');
          if (order && order.status === 'READY' && !order.assigned_rider_id) {
            await tx.order.update({ where: { id: order.id }, data: { dispatchStatus: 'SEARCHING' } });
          }
          events.push(
            await recordOrderEvent(tx, {
              orderId: pre.orderId,
              type: 'dispatch.offer_expired',
              payload: { offer_id: offerId, reason: 'accepted_after_expiry' },
            }),
          );
          return { kind: 'expired' };
        }
        if (!order || order.status !== 'READY') {
          await closeOffer(tx, offerId, 'CANCELLED', 'order_not_ready');
          return { kind: 'order_not_ready', status: order?.status ?? 'MISSING' };
        }
        if (order.assigned_rider_id) {
          await closeOffer(tx, offerId, 'CANCELLED', 'order_already_assigned');
          return { kind: 'already_assigned' };
        }

        const slot = await reserveRiderSlot(tx, riderId);
        if (!slot) {
          await closeOffer(tx, offerId, 'REJECTED', 'rider_at_capacity');
          await tx.order.update({ where: { id: order.id }, data: { dispatchStatus: 'SEARCHING' } });
          events.push(
            await recordOrderEvent(tx, {
              orderId: order.id,
              type: 'dispatch.offer_rejected',
              payload: { offer_id: offerId, reason: 'rider_at_capacity' },
            }),
          );
          return { kind: 'capacity' };
        }

        const batchId = await resolveBatch(tx, riderId, offer.batch_with_order_id);
        const assignment = await tx.riderAssignment.create({
          data: { orderId: order.id, riderId, offerId, batchId },
        });
        await tx.deliveryOffer.update({
          where: { id: offerId },
          data: { status: 'ACCEPTED', respondedAt: new Date(), responseReason: 'accepted' },
        });
        const updated = await tx.order.update({
          where: { id: order.id },
          data: { assignedRiderId: riderId, assignedAt: new Date(), dispatchStatus: 'ASSIGNED', batchId },
          select: { readyAt: true },
        });
        const rider = await tx.rider.findUnique({ where: { id: riderId }, select: { name: true } });
        events.push(
          await recordOrderEvent(tx, {
            orderId: order.id,
            type: 'rider.assigned',
            actorRole: 'rider',
            actorId: riderId,
            payload: {
              rider_id: riderId,
              rider_name: rider?.name ?? null,
              assignment_id: assignment.id,
              ...(batchId ? { batch_id: batchId } : {}),
            },
          }),
        );
        return { kind: 'accepted', assignmentId: assignment.id, batchId, readyAt: updated.readyAt };
      });
    } catch (err) {
      // Final safeguard: the partial unique index on ACTIVE assignments.
      if (isUniqueViolation(err)) outcome = { kind: 'already_assigned' };
      else throw err;
    }

    if (events.length > 0) eventBus.orderEvents.emit(events);

    switch (outcome.kind) {
      case 'accepted': {
        metrics.offerOutcomes.inc({ outcome: 'accepted' });
        if (outcome.readyAt) metrics.assignmentLatency.observe((Date.now() - outcome.readyAt.getTime()) / 1000);
        await Promise.allSettled([cancelOfferExpiry(offerId), locationStore.addActiveOrder(riderId, orderId)]);
        const order = await ordersRepository.findById(orderId);
        return {
          offer_id: offerId,
          order_id: orderId,
          status: 'ACCEPTED',
          assignment_id: outcome.assignmentId,
          rider_id: riderId,
          batch_id: outcome.batchId,
          order: order ? presentOrder(order) : null,
        };
      }
      case 'already_accepted': {
        const order = await ordersRepository.findById(orderId);
        return {
          offer_id: offerId,
          order_id: orderId,
          status: 'ACCEPTED',
          assignment_id: outcome.assignmentId,
          rider_id: riderId,
          batch_id: order?.batchId ?? null,
          order: order ? presentOrder(order) : null,
        };
      }
      case 'not_found':
        throw AppError.notFound('Offer not found', 'OFFER_NOT_FOUND');
      case 'not_pending':
        if (outcome.status === 'EXPIRED') {
          metrics.offerOutcomes.inc({ outcome: 'accept_after_expiry' });
          throw AppError.gone('Offer expired before it was accepted', 'OFFER_EXPIRED');
        }
        throw AppError.conflict(
          `Offer is ${outcome.status.toLowerCase()} and can no longer be accepted`,
          'OFFER_NOT_PENDING',
          {
            offer_status: outcome.status,
          },
        );
      case 'expired':
        metrics.offerOutcomes.inc({ outcome: 'accept_after_expiry' });
        await Promise.allSettled([cancelOfferExpiry(offerId), redispatch(orderId, 'offer_expired', offerId)]);
        throw AppError.gone('Offer expired before it was accepted', 'OFFER_EXPIRED');
      case 'order_not_ready':
        throw AppError.conflict(`Order is ${outcome.status} and cannot be assigned`, 'ORDER_NOT_READY');
      case 'already_assigned':
        throw AppError.conflict('Order is already assigned to another rider', 'ORDER_ALREADY_ASSIGNED');
      case 'capacity':
        metrics.offerOutcomes.inc({ outcome: 'capacity_rejected' });
        await Promise.allSettled([cancelOfferExpiry(offerId), redispatch(orderId, 'capacity', offerId)]);
        throw AppError.conflict('Rider is at carrying capacity', 'RIDER_AT_CAPACITY');
    }
  },

  async reject(ctx: AuthContext, riderId: string, offerId: string, reason?: string) {
    assertRider(ctx, riderId);
    const events: OrderEventMessage[] = [];
    const res = await withTransaction(async (tx) => {
      events.length = 0;
      const pre = await tx.deliveryOffer.findUnique({
        where: { id: offerId },
        select: { orderId: true, riderId: true },
      });
      if (!pre || pre.riderId !== riderId) return { kind: 'not_found' as const };
      const order = await ordersRepository.lockById(tx, pre.orderId);
      const offer = await lockOffer(tx, offerId);
      if (!offer) return { kind: 'not_found' as const };
      if (offer.status !== 'PENDING')
        return { kind: 'not_pending' as const, status: offer.status, orderId: pre.orderId };
      await closeOffer(tx, offerId, 'REJECTED', reason ? `rider: ${reason}` : 'rider_rejected');
      if (order && order.status === 'READY' && !order.assigned_rider_id) {
        await tx.order.update({ where: { id: order.id }, data: { dispatchStatus: 'SEARCHING' } });
      }
      events.push(
        await recordOrderEvent(tx, {
          orderId: pre.orderId,
          type: 'dispatch.offer_rejected',
          payload: { offer_id: offerId, reason: 'rider_rejected' },
        }),
      );
      return { kind: 'rejected' as const, orderId: pre.orderId };
    });
    if (events.length > 0) eventBus.orderEvents.emit(events);
    if (res.kind === 'not_found') throw AppError.notFound('Offer not found', 'OFFER_NOT_FOUND');
    if (res.kind === 'not_pending') {
      throw AppError.conflict(
        `Offer is ${res.status.toLowerCase()} and can no longer be rejected`,
        'OFFER_NOT_PENDING',
      );
    }
    metrics.offerOutcomes.inc({ outcome: 'rejected' });
    await Promise.allSettled([cancelOfferExpiry(offerId), redispatch(res.orderId, 'offer_rejected', offerId)]);
    return { offer_id: offerId, order_id: res.orderId, status: 'REJECTED' };
  },
};

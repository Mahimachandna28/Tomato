import { Prisma } from '@prisma/client';
import { env } from '../../config/env';
import type { OrderEventMessage } from '../../common/utils/event-bus';
import { withTransaction, type Tx } from '../../database/prisma';
import { recordOrderEvent } from '../orders/order-events';
import { ordersRepository } from '../orders/orders.repository';
import { publishAfterCommit } from '../orders/orders.service';
import type { WebhookEvent } from './payments.schemas';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export type WebhookOutcome =
  | { kind: 'processed'; orderId: string; paymentStatus: string; orderStatus: string }
  | { kind: 'ignored'; orderId: string | null; reason: string }
  | { kind: 'duplicate' }
  | { kind: 'order_not_found' }
  | { kind: 'amount_mismatch'; expected: number; received: number };

async function insertEventOnce(
  tx: Tx,
  event: WebhookEvent,
  signatureTimestamp: number,
  orderId: string | null,
): Promise<boolean> {
  // ON CONFLICT DO NOTHING on the primary key: a concurrent duplicate delivery
  // blocks on the first insert's uncommitted index entry, then inserts nothing.
  const inserted = await tx.$executeRaw`
    INSERT INTO payment_events (event_id, type, order_id, amount, status, signature_timestamp, payload, received_at, created_at, updated_at)
    VALUES (${event.id}, ${event.type}, ${orderId}::uuid, ${Math.round(event.data.amount)}, 'PROCESSED'::"PaymentEventStatus",
            ${signatureTimestamp}, ${JSON.stringify(event)}::jsonb, now(), now(), now())
    ON CONFLICT (event_id) DO NOTHING`;
  return inserted === 1;
}

async function markEvent(tx: Tx, eventId: string, status: 'PROCESSED' | 'IGNORED' | 'REJECTED', reason?: string) {
  await tx.paymentEvent.update({ where: { id: eventId }, data: { status, statusReason: reason ?? null } });
}

export const paymentsService = {
  /**
   * Processes a verified webhook exactly once. Event-id uniqueness, the order
   * row lock and the payment/order updates all happen in one transaction, so
   * concurrent or replayed deliveries cannot double-apply.
   */
  async handleVerifiedEvent(event: WebhookEvent, signatureTimestamp: number): Promise<WebhookOutcome> {
    const events: OrderEventMessage[] = [];
    const orderId = UUID.test(event.data.order_id) ? event.data.order_id.toLowerCase() : null;

    const outcome = await withTransaction<WebhookOutcome>(async (tx) => {
      events.length = 0;
      const order = orderId ? await ordersRepository.lockById(tx, orderId) : null;

      const fresh = await insertEventOnce(tx, event, signatureTimestamp, order ? order.id : null);
      if (!fresh) return { kind: 'duplicate' };

      if (!order) {
        await markEvent(tx, event.id, 'REJECTED', 'order_not_found');
        return { kind: 'order_not_found' };
      }

      if (event.type !== 'payment.succeeded' && event.type !== 'payment.failed') {
        await markEvent(tx, event.id, 'IGNORED', `unsupported_type:${event.type}`);
        return { kind: 'ignored', orderId: order.id, reason: 'unsupported_event_type' };
      }

      if (!Number.isInteger(event.data.amount) || event.data.amount !== order.total) {
        await markEvent(tx, event.id, 'REJECTED', 'amount_mismatch');
        return { kind: 'amount_mismatch', expected: order.total, received: event.data.amount };
      }

      if (event.type === 'payment.failed') {
        if (order.payment_status === 'SUCCEEDED') {
          await markEvent(tx, event.id, 'IGNORED', 'already_succeeded');
          return { kind: 'ignored', orderId: order.id, reason: 'already_succeeded' };
        }
        await tx.payment.update({
          where: { orderId: order.id },
          data: { status: 'FAILED', failedAt: new Date(), providerEventId: event.id },
        });
        await tx.order.update({ where: { id: order.id }, data: { paymentStatus: 'FAILED' } });
        events.push(
          await recordOrderEvent(tx, {
            orderId: order.id,
            type: 'payment.failed',
            payload: { event_id: event.id, amount: event.data.amount },
          }),
        );
        return { kind: 'processed', orderId: order.id, paymentStatus: 'FAILED', orderStatus: order.status };
      }

      // payment.succeeded
      if (order.payment_status === 'SUCCEEDED') {
        await markEvent(tx, event.id, 'IGNORED', 'already_succeeded');
        return { kind: 'ignored', orderId: order.id, reason: 'already_paid' };
      }
      const now = new Date();
      await tx.payment.update({
        where: { orderId: order.id },
        data: { status: 'SUCCEEDED', succeededAt: now, providerEventId: event.id },
      });
      const orderUpdate: Prisma.OrderUpdateInput = { paymentStatus: 'SUCCEEDED', paidAt: now };
      let orderStatus = order.status;
      if (env.AUTO_ACCEPT_ON_PAYMENT && order.status === 'PLACED') {
        orderUpdate.status = 'ACCEPTED';
        orderUpdate.acceptedAt = now;
        orderStatus = 'ACCEPTED';
      }
      await tx.order.update({ where: { id: order.id }, data: orderUpdate });
      events.push(
        await recordOrderEvent(tx, {
          orderId: order.id,
          type: 'payment.succeeded',
          payload: { event_id: event.id, amount: event.data.amount },
        }),
      );
      if (orderStatus !== order.status) {
        events.push(
          await recordOrderEvent(tx, {
            orderId: order.id,
            type: 'order.status_changed',
            fromStatus: order.status,
            toStatus: orderStatus,
            actorRole: 'admin',
            actorId: 'payment-webhook',
            payload: { reason: 'auto_accept_on_payment' },
          }),
        );
      }
      if (order.status === 'CANCELLED') {
        await markEvent(tx, event.id, 'PROCESSED', 'order_cancelled_refund_required');
      }
      return { kind: 'processed', orderId: order.id, paymentStatus: 'SUCCEEDED', orderStatus };
    });

    publishAfterCommit(events, false);
    return outcome;
  },
};

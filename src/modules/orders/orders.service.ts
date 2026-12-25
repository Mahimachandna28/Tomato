import type { OrderStatus, Prisma } from '@prisma/client';
import { env } from '../../config/env';
import { AppError } from '../../common/errors/app-error';
import type { AuthContext } from '../../common/types/auth';
import { eventBus, type OrderEventMessage } from '../../common/utils/event-bus';
import { isUniqueViolation, prisma, withTransaction, type Tx } from '../../database/prisma';
import { findIdempotentOrder, requestFingerprint } from './idempotency';
import { releaseRiderSlot } from '../riders/rider-capacity';
import { locationStore } from '../riders/location.store';
import { recordOrderEvent, writeOutbox } from './order-events';
import { checkTransition } from './order-state-machine';
import { presentOrder, type OrderJson } from './orders.presenter';
import { ordersRepository, type LockedOrderRow, type OrderWithRelations } from './orders.repository';
import type { CreateOrderInput, UpdateStatusInput } from './orders.schemas';

export interface PricedOrder {
  total: number;
  items: { name: string; unitPrice: number; quantity: number }[];
}

/** Derives the order total from items (or an explicit total). Pure; unit-tested. */
export function priceOrder(
  input: Pick<CreateOrderInput, 'items' | 'total'>,
  defaultItemPrice = env.DEFAULT_ITEM_PRICE,
): PricedOrder {
  if (input.items && input.items.length > 0) {
    const items = input.items.map((i) => ({
      name: i.name,
      unitPrice: i.unit_price ?? defaultItemPrice,
      quantity: i.quantity,
    }));
    const total = items.reduce((sum, i) => sum + i.unitPrice * i.quantity, 0);
    if (input.total !== undefined && input.total !== total) {
      throw AppError.badRequest(`total (${input.total}) does not match the sum of items (${total})`, 'TOTAL_MISMATCH');
    }
    if (total <= 0) throw AppError.validation('order total must be greater than zero');
    return { total, items };
  }
  if (input.total === undefined) throw AppError.validation('provide items (with unit_price) or total');
  return { total: input.total, items: [{ name: 'Order total', unitPrice: input.total, quantity: 1 }] };
}

/** Commits, then notifies after-commit subscribers (SSE publisher, outbox relay). */
export function publishAfterCommit(events: OrderEventMessage[], outboxWritten: boolean): void {
  if (events.length > 0) eventBus.orderEvents.emit(events);
  if (outboxWritten) eventBus.outboxWritten.emit();
}

export async function canViewOrder(
  ctx: AuthContext,
  order: { id: string; customerId: string; restaurantId: string; assignedRiderId: string | null },
): Promise<boolean> {
  switch (ctx.role) {
    case 'admin':
      return true;
    case 'customer':
      return order.customerId === ctx.actorId;
    case 'restaurant':
      return order.restaurantId === ctx.actorId;
    case 'rider': {
      if (!ctx.actorId) return false;
      if (order.assignedRiderId === ctx.actorId) return true;
      const offer = await prisma.deliveryOffer.findFirst({
        where: { orderId: order.id, riderId: ctx.actorId },
        select: { id: true },
      });
      return offer !== null;
    }
    default:
      return false;
  }
}

function assertCanWrite(ctx: AuthContext, row: LockedOrderRow): void {
  if (ctx.role === 'admin') return;
  const owns =
    (ctx.role === 'customer' && row.customer_id === ctx.actorId) ||
    (ctx.role === 'restaurant' && row.restaurant_id === ctx.actorId) ||
    (ctx.role === 'rider' && row.assigned_rider_id !== null && row.assigned_rider_id === ctx.actorId);
  if (!owns) throw AppError.forbidden('You are not allowed to update this order', 'FORBIDDEN_OWNERSHIP');
}

async function closeAssignment(tx: Tx, orderId: string, status: 'COMPLETED' | 'CANCELLED'): Promise<string | null> {
  const active = await tx.riderAssignment.findFirst({ where: { orderId, status: 'ACTIVE' } });
  if (!active) return null;
  const updated = await tx.riderAssignment.updateMany({
    where: { id: active.id, status: 'ACTIVE' },
    data: { status, releasedAt: new Date() },
  });
  if (updated.count === 1) await releaseRiderSlot(tx, active.riderId);
  return active.riderId;
}

export const ordersService = {
  /**
   * Idempotent order creation. The idempotency record is inserted in the same
   * transaction as the order; the UNIQUE (customer_id, key) index makes a
   * concurrent duplicate block on the first insert and then fail, rolling back
   * its own order. The loser then returns the winner's order. With no key
   * (null) every request creates a new order.
   */
  async create(
    ctx: AuthContext,
    input: CreateOrderInput,
    idempotencyKey: string | null,
  ): Promise<{ order: OrderJson; replayed: boolean; statusCode: number }> {
    if (ctx.role !== 'customer' || !ctx.actorId)
      throw AppError.forbidden('Only customers can place orders', 'FORBIDDEN_ROLE');
    const customerId = ctx.actorId;
    const fingerprint = requestFingerprint(input);

    const replay = async () => {
      if (idempotencyKey === null) return null;
      const hit = await findIdempotentOrder(customerId, idempotencyKey, fingerprint);
      if (!hit) return null;
      const existing = await ordersRepository.findById(hit.orderId);
      if (!existing) throw AppError.notFound('Order not found', 'ORDER_NOT_FOUND');
      return { order: presentOrder(existing), replayed: true, statusCode: hit.responseCode };
    };

    const earlier = await replay();
    if (earlier) return earlier;

    const priced = priceOrder(input);

    const [restaurant, customer] = await Promise.all([
      prisma.restaurant.findUnique({ where: { id: input.restaurant_id } }),
      prisma.customer.findUnique({ where: { id: customerId } }),
    ]);
    if (!restaurant) throw AppError.notFound('Restaurant not found', 'RESTAURANT_NOT_FOUND');
    if (!restaurant.isOpen) throw AppError.conflict('Restaurant is not accepting orders', 'RESTAURANT_CLOSED');
    if (!customer) throw AppError.unauthorized('Customer profile no longer exists', 'INVALID_TOKEN');

    const delivery =
      input.delivery ??
      (customer.defaultLat !== null && customer.defaultLng !== null
        ? { lat: customer.defaultLat, lng: customer.defaultLng, address: undefined }
        : null);
    if (!delivery) throw AppError.validation('delivery location is required (delivery.lat, delivery.lng)');

    const events: OrderEventMessage[] = [];
    let orderId: string;
    try {
      orderId = await withTransaction(async (tx) => {
        events.length = 0;
        const order = await tx.order.create({
          data: {
            customerId,
            restaurantId: restaurant.id,
            total: priced.total,
            deliveryLat: delivery.lat,
            deliveryLng: delivery.lng,
            deliveryAddress: delivery.address,
            notes: input.notes,
            items: { create: priced.items },
            payment: { create: { amount: priced.total } },
          },
        });
        events.push(
          await recordOrderEvent(tx, {
            orderId: order.id,
            type: 'order.placed',
            toStatus: 'PLACED',
            actorRole: 'customer',
            actorId: customerId,
            payload: { total: priced.total },
          }),
        );
        if (idempotencyKey !== null) {
          await tx.idempotencyRecord.create({
            data: { customerId, key: idempotencyKey, requestHash: fingerprint, orderId: order.id, responseCode: 201 },
          });
        }
        return order.id;
      });
    } catch (err) {
      if (isUniqueViolation(err)) {
        const winner = await replay();
        if (winner) return winner;
      }
      throw err;
    }
    publishAfterCommit(events, false);
    const order = await ordersRepository.findById(orderId);
    if (!order) throw AppError.notFound('Order not found');
    return { order: presentOrder(order), replayed: false, statusCode: 201 };
  },

  async get(ctx: AuthContext, orderId: string): Promise<OrderJson> {
    const order = await ordersRepository.findById(orderId);
    if (!order) throw AppError.notFound('Order not found', 'ORDER_NOT_FOUND');
    if (!(await canViewOrder(ctx, order))) {
      throw AppError.forbidden('You do not have access to this order', 'FORBIDDEN_OWNERSHIP');
    }
    return presentOrder(order);
  },

  async list(ctx: AuthContext, query: { status?: OrderStatus; limit: number }): Promise<OrderJson[]> {
    const where: Prisma.OrderWhereInput = {};
    if (query.status) where.status = query.status;
    if (ctx.role === 'customer') where.customerId = ctx.actorId;
    else if (ctx.role === 'restaurant') where.restaurantId = ctx.actorId;
    else if (ctx.role === 'rider') where.assignedRiderId = ctx.actorId;
    const orders: OrderWithRelations[] = await ordersRepository.list(where, query.limit);
    return orders.map(presentOrder);
  },

  async transition(
    ctx: AuthContext,
    orderId: string,
    input: UpdateStatusInput,
  ): Promise<{ order: OrderJson; changed: boolean }> {
    const to = input.status;
    const events: OrderEventMessage[] = [];
    let outbox = false;

    let released: string | null = null;
    const changed = await withTransaction(async (tx) => {
      events.length = 0;
      outbox = false;
      released = null;
      const row = await ordersRepository.lockById(tx, orderId);
      if (!row) throw AppError.notFound('Order not found', 'ORDER_NOT_FOUND');
      assertCanWrite(ctx, row);

      const from = row.status;
      if (from === to) return false; // idempotent repeat of the current state

      const check = checkTransition(ctx.role, from, to);
      if (!check.ok) {
        if (check.reason === 'ROLE_NOT_ALLOWED') {
          throw AppError.forbidden(`Role ${ctx.role} cannot move an order to ${to}`, 'FORBIDDEN_ROLE');
        }
        if (check.reason === 'CANCELLATION_NOT_ALLOWED') {
          throw AppError.conflict(
            `Role ${ctx.role} cannot cancel an order in status ${from}`,
            'CANCELLATION_NOT_ALLOWED',
            {
              from,
              to,
            },
          );
        }
        throw AppError.conflict(`Illegal status transition ${from} -> ${to}`, 'INVALID_STATUS_TRANSITION', {
          from,
          to,
        });
      }

      const now = new Date();
      const data: Prisma.OrderUpdateInput = { status: to };
      let releasedRider: string | null = null;

      switch (to) {
        case 'ACCEPTED':
          if (row.payment_status !== 'SUCCEEDED') {
            throw AppError.conflict('Payment must succeed before the order can be accepted', 'PAYMENT_REQUIRED', {
              payment_status: row.payment_status,
            });
          }
          data.acceptedAt = now;
          break;
        case 'READY':
          data.readyAt = now;
          data.dispatchStatus = 'SEARCHING';
          await writeOutbox(tx, {
            aggregateType: 'order',
            aggregateId: orderId,
            eventType: 'order.ready',
            payload: { orderId },
          });
          outbox = true;
          break;
        case 'PICKED_UP': {
          const assignment = await tx.riderAssignment.findFirst({ where: { orderId, status: 'ACTIVE' } });
          if (!assignment || !row.assigned_rider_id) {
            throw AppError.conflict('No rider has been assigned to this order yet', 'RIDER_NOT_ASSIGNED');
          }
          data.pickedUpAt = now;
          break;
        }
        case 'DELIVERED':
          data.deliveredAt = now;
          data.dispatchStatus = 'CLOSED';
          releasedRider = await closeAssignment(tx, orderId, 'COMPLETED');
          break;
        case 'CANCELLED':
          data.cancelledAt = now;
          data.cancelReason = input.reason ?? null;
          data.cancelledBy = ctx.role;
          data.dispatchStatus = 'CLOSED';
          await tx.deliveryOffer.updateMany({
            where: { orderId, status: 'PENDING' },
            data: { status: 'CANCELLED', respondedAt: now, responseReason: 'order_cancelled' },
          });
          releasedRider = await closeAssignment(tx, orderId, 'CANCELLED');
          break;
        default:
          throw AppError.conflict(`Illegal status transition ${from} -> ${to}`, 'INVALID_STATUS_TRANSITION');
      }

      await tx.order.update({ where: { id: orderId }, data });
      released = releasedRider;
      events.push(
        await recordOrderEvent(tx, {
          orderId,
          type: 'order.status_changed',
          fromStatus: from,
          toStatus: to,
          actorRole: ctx.role,
          actorId: ctx.actorId ?? ctx.userId,
          payload: {
            ...(input.reason ? { reason: input.reason } : {}),
            ...(releasedRider ? { released_rider_id: releasedRider } : {}),
          },
        }),
      );
      return true;
    });

    publishAfterCommit(events, outbox);
    if (released) await locationStore.removeActiveOrder(released, orderId).catch(() => undefined);
    const order = await ordersRepository.findById(orderId);
    if (!order) throw AppError.notFound('Order not found', 'ORDER_NOT_FOUND');
    return { order: presentOrder(order), changed };
  },
};

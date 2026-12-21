import { beforeEach, describe, expect, it } from 'vitest';
import { prisma } from '../../src/database/prisma';
import { resetState } from '../helpers/db';

async function makeRider(capacity = 2) {
  const user = await prisma.user.create({
    data: { email: `r${Math.random()}@t.io`, passwordHash: 'x', role: 'rider', name: 'R' },
  });
  return prisma.rider.create({ data: { userId: user.id, name: 'R', capacity } });
}

async function makeReadyOrder() {
  const cu = await prisma.user.create({
    data: { email: `c${Math.random()}@t.io`, passwordHash: 'x', role: 'customer', name: 'C' },
  });
  const customer = await prisma.customer.create({ data: { userId: cu.id } });
  const ru = await prisma.user.create({
    data: { email: `s${Math.random()}@t.io`, passwordHash: 'x', role: 'restaurant', name: 'S' },
  });
  const restaurant = await prisma.restaurant.create({ data: { userId: ru.id, name: 'S', lat: 28.6, lng: 77.2 } });
  return prisma.order.create({
    data: {
      customerId: customer.id,
      restaurantId: restaurant.id,
      total: 500,
      status: 'READY',
      paymentStatus: 'SUCCEEDED',
      deliveryLat: 28.61,
      deliveryLng: 77.21,
    },
  });
}

describe('database invariants (final safeguard)', () => {
  beforeEach(resetState);

  it('rejects active_count above capacity', async () => {
    const rider = await makeRider(2);
    await expect(prisma.rider.update({ where: { id: rider.id }, data: { activeCount: 3 } })).rejects.toThrow(
      /riders_active_count_within_capacity/,
    );
  });

  it('rejects negative active_count', async () => {
    const rider = await makeRider(2);
    await expect(prisma.rider.update({ where: { id: rider.id }, data: { activeCount: -1 } })).rejects.toThrow(
      /riders_active_count_non_negative/,
    );
  });

  it('allows only one PENDING offer per order', async () => {
    const order = await makeReadyOrder();
    const [r1, r2] = [await makeRider(), await makeRider()];
    const expiresAt = new Date(Date.now() + 30_000);
    await prisma.deliveryOffer.create({ data: { orderId: order.id, riderId: r1.id, expiresAt } });
    await expect(
      prisma.deliveryOffer.create({ data: { orderId: order.id, riderId: r2.id, expiresAt } }),
    ).rejects.toThrow();
    // A non-pending offer for the same order is fine.
    await prisma.deliveryOffer.create({ data: { orderId: order.id, riderId: r2.id, expiresAt, status: 'EXPIRED' } });
  });

  it('allows only one ACTIVE assignment per order', async () => {
    const order = await makeReadyOrder();
    const [r1, r2] = [await makeRider(), await makeRider()];
    const expiresAt = new Date(Date.now() + 30_000);
    const o1 = await prisma.deliveryOffer.create({
      data: { orderId: order.id, riderId: r1.id, expiresAt, status: 'ACCEPTED' },
    });
    const o2 = await prisma.deliveryOffer.create({
      data: { orderId: order.id, riderId: r2.id, expiresAt, status: 'ACCEPTED' },
    });
    await prisma.riderAssignment.create({ data: { orderId: order.id, riderId: r1.id, offerId: o1.id } });
    await expect(
      prisma.riderAssignment.create({ data: { orderId: order.id, riderId: r2.id, offerId: o2.id } }),
    ).rejects.toThrow();
  });

  it('rejects ACCEPTED orders without a successful payment', async () => {
    const order = await makeReadyOrder();
    await expect(
      prisma.order.update({ where: { id: order.id }, data: { status: 'ACCEPTED', paymentStatus: 'PENDING' } }),
    ).rejects.toThrow(/orders_accept_requires_payment/);
  });

  it('payment event ids are unique', async () => {
    const data = {
      id: 'evt_dup',
      type: 'payment.succeeded',
      status: 'PROCESSED' as const,
      signatureTimestamp: 1,
      payload: {},
    };
    await prisma.paymentEvent.create({ data });
    await expect(prisma.paymentEvent.create({ data })).rejects.toThrow();
  });

  it('idempotency keys are unique per customer', async () => {
    const o1 = await makeReadyOrder();
    const o2 = await prisma.order.create({
      data: { customerId: o1.customerId, restaurantId: o1.restaurantId, total: 100, deliveryLat: 1, deliveryLng: 1 },
    });
    await prisma.idempotencyRecord.create({
      data: { customerId: o1.customerId, key: 'k1', requestHash: 'h', orderId: o1.id, responseCode: 201 },
    });
    await expect(
      prisma.idempotencyRecord.create({
        data: { customerId: o1.customerId, key: 'k1', requestHash: 'h', orderId: o2.id, responseCode: 201 },
      }),
    ).rejects.toThrow();
  });
});

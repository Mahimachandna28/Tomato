import request from 'supertest';
import { beforeEach, describe, expect, it } from 'vitest';
import { createApp } from '../../src/app';
import { prisma } from '../../src/database/prisma';
import { dispatchService } from '../../src/modules/dispatch/dispatch.service';
import { closeQueues } from '../../src/queues/queues';
import { resetState } from '../helpers/db';
import { createRestaurant, DELHI } from '../helpers/factories';
import { onlineRider, readyOrder } from '../helpers/flow';
import { acceptOffer, listOffers } from '../helpers/offers';
import { setStatus } from '../helpers/orders';

const app = createApp();
const NEAR_A = { lat: DELHI.lat + 0.0018, lng: DELHI.lng }; // restaurant B ~200 m from A

/**
 * Rider R1 sits at restaurant A and carries order 1 (accepted, READY).
 * Rider R2 is idle ~1.3 km from restaurant B.
 */
async function carryingRider() {
  const r1 = await onlineRider(app, 0.001);
  const restaurantA = await createRestaurant(DELHI);
  const first = await readyOrder(app, { restaurant: restaurantA });
  const offered = await dispatchService.runDispatch(first.orderId);
  expect(offered).toMatchObject({ kind: 'offered', riderId: r1.id });
  const acc = await acceptOffer(app, r1.id, r1.token, (offered as { offerId: string }).offerId);
  expect(acc.status).toBe(200);
  const r2 = await onlineRider(app, 0.0135);
  const restaurantB = await createRestaurant(NEAR_A);
  return { r1, r2, first, restaurantA, restaurantB };
}

describe('order batching', () => {
  beforeEach(async () => {
    await closeQueues();
    await resetState();
  });

  it('offers a compatible second order to the rider already at a nearby restaurant and batches on accept', async () => {
    const { r1, first, restaurantB } = await carryingRider();
    const second = await readyOrder(app, { restaurant: restaurantB });

    const res = await dispatchService.runDispatch(second.orderId);
    expect(res).toMatchObject({ kind: 'offered', riderId: r1.id });
    const offer = await prisma.deliveryOffer.findFirstOrThrow({ where: { orderId: second.orderId } });
    expect(offer.batchWithOrderId).toBe(first.orderId);

    const listed = await listOffers(app, r1.id, r1.token);
    expect(listed.body.offers).toEqual([
      expect.objectContaining({ offer_id: offer.id, order_id: second.orderId, batch_with_order_id: first.orderId }),
    ]);
    const event = await prisma.orderEvent.findFirstOrThrow({
      where: { orderId: second.orderId, type: 'dispatch.offer_created' },
    });
    expect(event.payload).toMatchObject({ batched: true, batch_with_order_id: first.orderId });

    expect((await acceptOffer(app, r1.id, r1.token, offer.id)).status).toBe(200);
    const [o1, o2] = await Promise.all([
      prisma.order.findUniqueOrThrow({ where: { id: first.orderId } }),
      prisma.order.findUniqueOrThrow({ where: { id: second.orderId } }),
    ]);
    expect(o1.batchId).toBeTruthy();
    expect(o2.batchId).toBe(o1.batchId);
    expect(o2.assignedRiderId).toBe(r1.id);
    const assignments = await prisma.riderAssignment.findMany({ where: { riderId: r1.id, status: 'ACTIVE' } });
    expect(assignments.map((a) => a.batchId)).toEqual([o1.batchId, o1.batchId]);
    expect((await prisma.rider.findUniqueOrThrow({ where: { id: r1.id } })).activeCount).toBe(2);

    // The batch is delivered as two normal orders; capacity is fully released.
    for (const id of [first.orderId, second.orderId]) {
      expect((await setStatus(app, r1.token, id, 'PICKED_UP')).status).toBe(200);
    }
    for (const id of [first.orderId, second.orderId]) {
      expect((await setStatus(app, r1.token, id, 'DELIVERED')).status).toBe(200);
    }
    expect((await prisma.rider.findUniqueOrThrow({ where: { id: r1.id } })).activeCount).toBe(0);
    const json = await request(app)
      .get(`/api/orders/${second.orderId}`)
      .set('Authorization', `Bearer ${second.customer.token}`);
    expect(json.body.batch_id).toBe(o1.batchId);
  });

  it.each([
    ['the carried order is already picked up', 'picked'],
    ['the drop-offs are too far apart', 'drop'],
    ['the carried order has waited longer than the batch window', 'wait'],
  ])('does not batch when %s', async (_label, mode) => {
    const { r1, r2, first, restaurantB } = await carryingRider();
    if (mode === 'picked') await setStatus(app, r1.token, first.orderId, 'PICKED_UP');
    if (mode === 'wait') {
      await prisma.order.update({ where: { id: first.orderId }, data: { assignedAt: new Date(Date.now() - 301_000) } });
    }
    const second = await readyOrder(app, {
      restaurant: restaurantB,
      ...(mode === 'drop' ? { delivery: { lat: DELHI.lat - 0.03, lng: DELHI.lng } } : {}),
    });
    const res = await dispatchService.runDispatch(second.orderId);
    expect(res).toMatchObject({ kind: 'offered', riderId: r2.id });
    const offer = await prisma.deliveryOffer.findFirstOrThrow({ where: { orderId: second.orderId } });
    expect(offer.batchWithOrderId).toBeNull();
  });

  it('accepting a batch offer after the partner order moved on assigns without batching', async () => {
    const { r1, first, restaurantB } = await carryingRider();
    const second = await readyOrder(app, { restaurant: restaurantB });
    const res = await dispatchService.runDispatch(second.orderId);
    expect(res).toMatchObject({ kind: 'offered', riderId: r1.id });
    await setStatus(app, r1.token, first.orderId, 'PICKED_UP'); // partner no longer READY

    const acc = await acceptOffer(app, r1.id, r1.token, (res as { offerId: string }).offerId);
    expect(acc.status).toBe(200);
    const o2 = await prisma.order.findUniqueOrThrow({ where: { id: second.orderId } });
    expect(o2.assignedRiderId).toBe(r1.id);
    expect(o2.batchId).toBeNull();
    expect((await prisma.order.findUniqueOrThrow({ where: { id: first.orderId } })).batchId).toBeNull();
  });

  it('never batches beyond rider capacity', async () => {
    const { r1, restaurantB } = await carryingRider();
    await prisma.rider.update({ where: { id: r1.id }, data: { capacity: 1 } });
    const second = await readyOrder(app, { restaurant: restaurantB });
    const res = await dispatchService.runDispatch(second.orderId);
    expect(res).toMatchObject({ kind: 'offered' });
    expect((res as { riderId: string }).riderId).not.toBe(r1.id);
  });
});

describe('surge-aware dispatch', () => {
  beforeEach(async () => {
    await closeQueues();
    await resetState();
  });

  it('records surge level when READY demand outstrips nearby free riders', async () => {
    const rider = await onlineRider(app, 0.002, 0, 1);
    const restaurant = await createRestaurant(DELHI);
    const orders = [];
    for (let i = 0; i < 4; i++) orders.push(await readyOrder(app, { restaurant }));

    const res = await dispatchService.runDispatch(orders[0]!.orderId);
    expect(res).toMatchObject({ kind: 'offered', riderId: rider.id });
    const offer = await prisma.deliveryOffer.findFirstOrThrow({ where: { orderId: orders[0]!.orderId } });
    expect(offer.surgeLevel).toBe(4); // 4 READY orders / 1 free rider
    const event = await prisma.orderEvent.findFirstOrThrow({
      where: { orderId: orders[0]!.orderId, type: 'dispatch.offer_created' },
    });
    expect(event.payload).toMatchObject({ surge: true, surge_level: 4 });
  });

  it('does not flag surge when supply covers demand', async () => {
    for (let i = 0; i < 3; i++) await onlineRider(app, 0.002 * (i + 1));
    const { orderId } = await readyOrder(app);
    await dispatchService.runDispatch(orderId);
    const offer = await prisma.deliveryOffer.findFirstOrThrow({ where: { orderId } });
    expect(offer.surgeLevel).toBeCloseTo(0.33, 2);
    const event = await prisma.orderEvent.findFirstOrThrow({ where: { orderId, type: 'dispatch.offer_created' } });
    expect(event.payload).not.toHaveProperty('surge');
  });
});

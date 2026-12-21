import request from 'supertest';
import { beforeEach, describe, expect, it } from 'vitest';
import { createApp } from '../../src/app';
import { prisma } from '../../src/database/prisma';
import { dispatchService } from '../../src/modules/dispatch/dispatch.service';
import { closeQueues } from '../../src/queues/queues';
import { resetState } from '../helpers/db';
import { createAdmin } from '../helpers/factories';
import { onlineRider, readyOrder } from '../helpers/flow';
import { acceptOffer, listOffers, rejectOffer } from '../helpers/offers';
import { setStatus } from '../helpers/orders';

const app = createApp();

async function offeredOrder() {
  const rider = await onlineRider(app, 0.002);
  const backup = await onlineRider(app, 0.01);
  const flow = await readyOrder(app);
  const res = await dispatchService.runDispatch(flow.orderId);
  if (res.kind !== 'offered') throw new Error(`expected offer, got ${res.kind}`);
  return { ...flow, rider, backup, offerId: res.offerId };
}

describe('rider offers', () => {
  beforeEach(async () => {
    await closeQueues();
    await resetState();
  });

  it('GET /api/riders/:id/offers returns {offers:[{offer_id, order_id}]} for that rider only', async () => {
    const { rider, backup, orderId, offerId } = await offeredOrder();
    const res = await listOffers(app, rider.id, rider.token);
    expect(res.status).toBe(200);
    expect(res.body.offers).toHaveLength(1);
    expect(res.body.offers[0]).toMatchObject({ offer_id: offerId, order_id: orderId });
    expect(res.body.offers[0].expires_in_ms).toBeGreaterThan(25_000);

    expect((await listOffers(app, backup.id, backup.token)).body).toEqual({ offers: [] });
    expect((await listOffers(app, rider.id, backup.token)).status).toBe(403);
  });

  it('accepting assigns the rider, reserves capacity and completes on delivery', async () => {
    const { rider, orderId, offerId, customer, restaurant } = await offeredOrder();
    const res = await acceptOffer(app, rider.id, rider.token, offerId);
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ offer_id: offerId, order_id: orderId, status: 'ACCEPTED', rider_id: rider.id });
    expect(res.body.order).toMatchObject({
      id: orderId,
      status: 'READY',
      rider_id: rider.id,
      dispatch_status: 'ASSIGNED',
    });
    expect((await prisma.rider.findUniqueOrThrow({ where: { id: rider.id } })).activeCount).toBe(1);
    expect((await listOffers(app, rider.id, rider.token)).body.offers).toEqual([]);

    const seen = await request(app).get(`/api/orders/${orderId}`).set('Authorization', `Bearer ${customer.token}`);
    expect(seen.body.rider).toMatchObject({ id: rider.id });
    // Assigned rider can view the order; restaurant cannot mark DELIVERED.
    expect(
      (await request(app).get(`/api/orders/${orderId}`).set('Authorization', `Bearer ${rider.token}`)).status,
    ).toBe(200);

    expect((await setStatus(app, rider.token, orderId, 'PICKED_UP')).status).toBe(200);
    expect((await setStatus(app, restaurant.token, orderId, 'DELIVERED')).status).toBe(403);
    const delivered = await setStatus(app, rider.token, orderId, 'DELIVERED');
    expect(delivered.status).toBe(200);
    expect(delivered.body.status).toBe('DELIVERED');
    expect((await prisma.rider.findUniqueOrThrow({ where: { id: rider.id } })).activeCount).toBe(0);
    const asg = await prisma.riderAssignment.findFirstOrThrow({ where: { orderId } });
    expect(asg.status).toBe('COMPLETED');
  });

  it('rejects acceptance by another rider and of a non-pending offer', async () => {
    const { rider, backup, offerId } = await offeredOrder();
    expect((await acceptOffer(app, rider.id, backup.token, offerId)).status).toBe(403);
    const notMine = await acceptOffer(app, backup.id, backup.token, offerId);
    expect(notMine.status).toBe(404);
    expect(notMine.body.error.code).toBe('OFFER_NOT_FOUND');

    expect((await rejectOffer(app, rider.id, rider.token, offerId)).status).toBe(200);
    const after = await acceptOffer(app, rider.id, rider.token, offerId);
    expect(after.status).toBe(409);
    expect(after.body.error.code).toBe('OFFER_NOT_PENDING');
  });

  it('a rejected order is offered to the next eligible rider', async () => {
    const { rider, backup, orderId, offerId } = await offeredOrder();
    const rej = await rejectOffer(app, rider.id, rider.token, offerId);
    expect(rej.body).toMatchObject({ offer_id: offerId, status: 'REJECTED' });
    const next = await dispatchService.runDispatch(orderId);
    expect(next).toMatchObject({ kind: 'offered', riderId: backup.id });
    expect(await prisma.deliveryOffer.count({ where: { orderId, status: 'PENDING' } })).toBe(1);
  });

  it('cancelling an assigned order releases the rider capacity', async () => {
    const { rider, orderId, offerId } = await offeredOrder();
    await acceptOffer(app, rider.id, rider.token, offerId);
    const admin = await createAdmin();
    expect((await setStatus(app, admin.token, orderId, 'CANCELLED', 'kitchen fire')).status).toBe(200);
    expect((await prisma.rider.findUniqueOrThrow({ where: { id: rider.id } })).activeCount).toBe(0);
    expect((await prisma.riderAssignment.findFirstOrThrow({ where: { orderId } })).status).toBe('CANCELLED');
  });
});

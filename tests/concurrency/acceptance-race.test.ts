import { beforeEach, describe, expect, it } from 'vitest';
import { createApp } from '../../src/app';
import { prisma } from '../../src/database/prisma';
import { dispatchService } from '../../src/modules/dispatch/dispatch.service';
import { closeQueues } from '../../src/queues/queues';
import { resetState } from '../helpers/db';
import { onlineRider, readyOrder } from '../helpers/flow';
import { acceptOffer, forceOffer } from '../helpers/offers';

const app = createApp();

describe('concurrency: offer acceptance', () => {
  beforeEach(async () => {
    await closeQueues();
    await resetState();
  });

  it('two riders accepting the same order: exactly one assignment (even if two offers existed)', async () => {
    const a = await onlineRider(app, 0.001);
    const b = await onlineRider(app, 0.002);
    const { orderId } = await readyOrder(app);

    // Defence in depth: temporarily drop the one-pending-offer index so two live
    // offers for the same order can exist, then race both acceptances.
    await prisma.$executeRawUnsafe('DROP INDEX IF EXISTS "delivery_offers_one_pending_per_order"');
    try {
      const oa = await forceOffer(orderId, a.id);
      const ob = await forceOffer(orderId, b.id);
      const [ra, rb] = await Promise.all([
        acceptOffer(app, a.id, a.token, oa.id),
        acceptOffer(app, b.id, b.token, ob.id),
      ]);
      const codes = [ra.status, rb.status].sort();
      expect(codes).toEqual([200, 409]);
      const loser = ra.status === 409 ? ra : rb;
      expect(loser.body.error.code).toBe('ORDER_ALREADY_ASSIGNED');
    } finally {
      await prisma.deliveryOffer.updateMany({ where: { orderId, status: 'PENDING' }, data: { status: 'CANCELLED' } });
      await prisma.$executeRawUnsafe(
        `CREATE UNIQUE INDEX IF NOT EXISTS "delivery_offers_one_pending_per_order" ON "delivery_offers" ("order_id") WHERE "status" = 'PENDING'`,
      );
    }
    expect(await prisma.riderAssignment.count({ where: { orderId, status: 'ACTIVE' } })).toBe(1);
    const riders = await prisma.rider.findMany({ where: { id: { in: [a.id, b.id] } } });
    expect(riders.reduce((s, r) => s + r.activeCount, 0)).toBe(1);
  });

  it('one rider accepting 6 offers simultaneously never exceeds capacity 2', async () => {
    const rider = await onlineRider(app, 0.001, 0, 2);
    const offers: string[] = [];
    for (let i = 0; i < 6; i++) {
      const { orderId } = await readyOrder(app);
      offers.push((await forceOffer(orderId, rider.id)).id);
    }
    const results = await Promise.all(offers.map((id) => acceptOffer(app, rider.id, rider.token, id)));
    const ok = results.filter((r) => r.status === 200);
    const full = results.filter((r) => r.status === 409);
    expect(ok).toHaveLength(2);
    expect(full).toHaveLength(4);
    expect(full.every((r) => r.body.error.code === 'RIDER_AT_CAPACITY')).toBe(true);
    const db = await prisma.rider.findUniqueOrThrow({ where: { id: rider.id } });
    expect(db.activeCount).toBe(2);
    expect(await prisma.riderAssignment.count({ where: { riderId: rider.id, status: 'ACTIVE' } })).toBe(2);
  });

  it('the same offer accepted 15 times in parallel yields one assignment', async () => {
    const rider = await onlineRider(app);
    const { orderId } = await readyOrder(app);
    const res = await dispatchService.runDispatch(orderId);
    if (res.kind !== 'offered') throw new Error(res.kind);
    const results = await Promise.all(
      Array.from({ length: 15 }, () => acceptOffer(app, rider.id, rider.token, res.offerId)),
    );
    expect(results.every((r) => r.status === 200)).toBe(true);
    expect(new Set(results.map((r) => r.body.assignment_id)).size).toBe(1);
    expect(await prisma.riderAssignment.count({ where: { orderId } })).toBe(1);
    expect((await prisma.rider.findUniqueOrThrow({ where: { id: rider.id } })).activeCount).toBe(1);
  });

  it('rider with exhausted capacity receives no offers and cannot accept one', async () => {
    const busy = await onlineRider(app, 0.001, 0, 1);
    await prisma.rider.update({ where: { id: busy.id }, data: { activeCount: 1 } });
    const { orderId } = await readyOrder(app);
    expect((await dispatchService.runDispatch(orderId)).kind).toBe('no_candidates');
    const forced = await forceOffer(orderId, busy.id);
    const res = await acceptOffer(app, busy.id, busy.token, forced.id);
    expect(res.status).toBe(409);
    expect(res.body.error.code).toBe('RIDER_AT_CAPACITY');
    expect((await prisma.rider.findUniqueOrThrow({ where: { id: busy.id } })).activeCount).toBe(1);
  });
});

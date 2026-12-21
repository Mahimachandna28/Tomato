import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createApp } from '../../src/app';
import { prisma } from '../../src/database/prisma';
import { dispatchService } from '../../src/modules/dispatch/dispatch.service';
import { closeQueues, queues } from '../../src/queues/queues';
import { startWorkers, type RunningWorkers } from '../../src/workers';
import { resetState } from '../helpers/db';
import { onlineRider, readyOrder, waitFor } from '../helpers/flow';
import { setOfferDeadline } from '../helpers/offers';

const app = createApp();

describe('concurrency: worker crash and restart recovery', () => {
  let running: RunningWorkers | undefined;
  beforeEach(async () => {
    await closeQueues();
    await resetState();
  });
  afterEach(async () => {
    await running?.close();
    running = undefined;
  });

  it('outbox row survives a crash before publication and is dispatched after restart', async () => {
    const rider = await onlineRider(app);
    const { orderId } = await readyOrder(app); // no worker running = "crashed"
    // Simulate the crash window: the queued job is lost and the relay never committed PUBLISHED.
    await queues.dispatch().obliterate({ force: true });
    await prisma.outboxEvent.updateMany({
      where: { aggregateId: orderId },
      data: { status: 'PENDING', publishedAt: null },
    });
    expect(await prisma.deliveryOffer.count({ where: { orderId } })).toBe(0);

    running = await startWorkers({ outboxPollMs: 50, maintenance: false }); // "restart"
    const offer = await waitFor(() => prisma.deliveryOffer.findFirst({ where: { orderId } }), 10_000);
    expect(offer.riderId).toBe(rider.id);
    expect(await prisma.deliveryOffer.count({ where: { orderId } })).toBe(1);
  });

  it('READY orders with no job at all are recovered by the maintenance sweep', async () => {
    const rider = await onlineRider(app);
    const { orderId } = await readyOrder(app);
    await queues.dispatch().obliterate({ force: true });
    // Pretend the order has been READY for a while and its outbox row was already published.
    await prisma.order.update({ where: { id: orderId }, data: { readyAt: new Date(Date.now() - 60_000) } });
    running = await startWorkers({ outboxPollMs: 50, maintenanceEveryMs: 200 });
    const offer = await waitFor(() => prisma.deliveryOffer.findFirst({ where: { orderId } }), 10_000);
    expect(offer.riderId).toBe(rider.id);
  });

  it('an offer whose expiry job was lost is expired by the stale-offer sweep after restart', async () => {
    await onlineRider(app, 0.001);
    const second = await onlineRider(app, 0.01);
    const { orderId } = await readyOrder(app);
    const res = await dispatchService.runDispatch(orderId);
    if (res.kind !== 'offered') throw new Error(res.kind);
    await queues.offerExpiry().obliterate({ force: true }); // expiry job lost in the crash
    await setOfferDeadline(res.offerId, -1);
    running = await startWorkers({ outboxPollMs: 50, maintenanceEveryMs: 200 });
    const next = await waitFor(
      () => prisma.deliveryOffer.findFirst({ where: { orderId, status: 'PENDING', riderId: second.id } }),
      10_000,
    );
    expect(next).toBeTruthy();
    expect((await prisma.deliveryOffer.findUniqueOrThrow({ where: { id: res.offerId } })).status).toBe('EXPIRED');
  });
});

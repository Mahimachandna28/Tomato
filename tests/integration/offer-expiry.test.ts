import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createApp } from '../../src/app';
import { prisma } from '../../src/database/prisma';
import { dispatchService } from '../../src/modules/dispatch/dispatch.service';
import { expiryService } from '../../src/modules/dispatch/expiry.service';
import { closeQueues, queues } from '../../src/queues/queues';
import { startWorkers, type RunningWorkers } from '../../src/workers';
import { resetState } from '../helpers/db';
import { ageRiderPing } from '../helpers/location';
import { onlineRider, readyOrder, waitFor } from '../helpers/flow';
import { acceptOffer, setOfferDeadline } from '../helpers/offers';

const app = createApp();

async function offered() {
  const first = await onlineRider(app, 0.001);
  const second = await onlineRider(app, 0.01);
  const flow = await readyOrder(app);
  const res = await dispatchService.runDispatch(flow.orderId);
  if (res.kind !== 'offered') throw new Error(res.kind);
  return { ...flow, first, second, offerId: res.offerId };
}

describe('offer expiry and retry', () => {
  let running: RunningWorkers | undefined;
  beforeEach(async () => {
    await closeQueues();
    await resetState();
  });
  afterEach(async () => {
    await running?.close();
    running = undefined;
  });

  it('schedules a 30s expiry job when an offer is created', async () => {
    const { offerId } = await offered();
    const job = await queues.offerExpiry().getJob(`expire-${offerId}`);
    expect(job).toBeTruthy();
    expect(job!.opts.delay).toBeGreaterThan(29_000);
    expect(job!.opts.delay).toBeLessThanOrEqual(30_100);
  });

  it('expiry by the database clock moves the order to the next rider', async () => {
    const { orderId, offerId, second } = await offered();
    // Not yet due: the expiry handler refuses to expire it early.
    expect((await expiryService.expireOffer(offerId)).kind).toBe('not_due');

    await setOfferDeadline(offerId, -1);
    expect((await expiryService.expireOffer(offerId)).kind).toBe('expired');
    expect((await prisma.deliveryOffer.findUniqueOrThrow({ where: { id: offerId } })).status).toBe('EXPIRED');
    // A re-dispatch job was enqueued; run the dispatch to completion.
    const next = await dispatchService.runDispatch(orderId);
    expect(next).toMatchObject({ kind: 'offered', riderId: second.id });
    // Expired offers never count as assignments.
    expect(await prisma.riderAssignment.count()).toBe(0);
  });

  it('end to end: the worker expires the offer and re-offers to the next rider', async () => {
    const { orderId, offerId, second } = await offered();
    running = await startWorkers({ outboxPollMs: 50, maintenanceEveryMs: 200 });
    await setOfferDeadline(offerId, -1); // maintenance sweep picks it up even before the 30s job
    const next = await waitFor(
      () => prisma.deliveryOffer.findFirst({ where: { orderId, status: 'PENDING', riderId: second.id } }),
      10_000,
    );
    expect(next.id).not.toBe(offerId);
  });

  it('cancels pending offers of riders who go offline and re-dispatches', async () => {
    const { orderId, offerId, first, second } = await offered();
    await ageRiderPing(first.id, 61_000);
    const res = await expiryService.sweepOfflineRiders();
    expect(res).toEqual({ offline: 1, offersCancelled: 1 });
    expect((await prisma.deliveryOffer.findUniqueOrThrow({ where: { id: offerId } })).status).toBe('CANCELLED');
    expect(await dispatchService.runDispatch(orderId)).toMatchObject({ kind: 'offered', riderId: second.id });
  });

  it('acceptance just before the deadline succeeds', async () => {
    const { first, offerId } = await offered();
    await setOfferDeadline(offerId, 1_000);
    const res = await acceptOffer(app, first.id, first.token, offerId);
    expect(res.status).toBe(200);
  });

  it('acceptance after the deadline is rejected even though no expiry job has run', async () => {
    const { first, offerId, orderId } = await offered();
    await setOfferDeadline(offerId, -1);
    const res = await acceptOffer(app, first.id, first.token, offerId);
    expect(res.status).toBe(410);
    expect(res.body.error.code).toBe('OFFER_EXPIRED');
    expect((await prisma.deliveryOffer.findUniqueOrThrow({ where: { id: offerId } })).status).toBe('EXPIRED');
    expect(await prisma.riderAssignment.count({ where: { orderId } })).toBe(0);
    expect((await prisma.rider.findUniqueOrThrow({ where: { id: first.id } })).activeCount).toBe(0);
    expect(await queues.dispatch().getJob(`offer_expired-${orderId}-${offerId}`)).toBeTruthy();
  });
});

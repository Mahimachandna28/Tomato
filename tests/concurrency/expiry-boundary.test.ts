import { beforeEach, describe, expect, it } from 'vitest';
import { createApp } from '../../src/app';
import { prisma } from '../../src/database/prisma';
import { dispatchService } from '../../src/modules/dispatch/dispatch.service';
import { expiryService } from '../../src/modules/dispatch/expiry.service';
import { closeQueues } from '../../src/queues/queues';
import { resetState } from '../helpers/db';
import { onlineRider, readyOrder, waitFor } from '../helpers/flow';
import { acceptOffer, setOfferDeadline } from '../helpers/offers';

const app = createApp();

describe('concurrency: acceptance racing the expiry deadline', () => {
  beforeEach(async () => {
    await closeQueues();
    await resetState();
  });

  it('accept and expire racing on the same offer: exactly one terminal outcome', async () => {
    for (let round = 0; round < 10; round++) {
      const rider = await onlineRider(app, 0.001);
      const { orderId } = await readyOrder(app);
      const res = await dispatchService.runDispatch(orderId);
      if (res.kind !== 'offered') throw new Error(res.kind);
      // Deadline lands inside the race window.
      await setOfferDeadline(res.offerId, 5);
      await new Promise((r) => setTimeout(r, round % 3)); // vary interleavings
      const [acc, exp] = await Promise.all([
        acceptOffer(app, rider.id, rider.token, res.offerId),
        expiryService.expireOffer(res.offerId),
      ]);
      const offer = await prisma.deliveryOffer.findUniqueOrThrow({ where: { id: res.offerId } });
      const assignments = await prisma.riderAssignment.count({ where: { orderId } });
      if (acc.status === 200) {
        expect(offer.status).toBe('ACCEPTED');
        expect(exp.kind).not.toBe('expired');
        expect(assignments).toBe(1);
      } else {
        expect(acc.status).toBe(410);
        expect(offer.status).toBe('EXPIRED');
        expect(assignments).toBe(0);
      }
      await resetState();
    }
  });

  it('an offer accepted 1ms after its deadline is refused (database clock decides)', async () => {
    const rider = await onlineRider(app, 0.001);
    const { orderId } = await readyOrder(app);
    const res = await dispatchService.runDispatch(orderId);
    if (res.kind !== 'offered') throw new Error(res.kind);
    await setOfferDeadline(res.offerId, 50);
    // Wait (by polling the DB clock, not a fixed sleep) until the deadline has passed.
    await waitFor(
      async () => {
        const rows = await prisma.$queryRaw<{ due: boolean }[]>`
        SELECT expires_at <= clock_timestamp() AS due FROM delivery_offers WHERE id = ${res.offerId}::uuid`;
        return rows[0]?.due;
      },
      2_000,
      5,
    );
    const late = await acceptOffer(app, rider.id, rider.token, res.offerId);
    expect(late.status).toBe(410);
  });
});

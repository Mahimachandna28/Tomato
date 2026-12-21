import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createApp } from '../../src/app';
import { prisma } from '../../src/database/prisma';
import { dispatchService } from '../../src/modules/dispatch/dispatch.service';
import { relayOutboxOnce } from '../../src/queues/outbox-relay';
import { closeQueues, queues } from '../../src/queues/queues';
import { startWorkers, type RunningWorkers } from '../../src/workers';
import { resetState } from '../helpers/db';
import { ageRiderPing } from '../helpers/location';
import { onlineRider, readyOrder, waitFor } from '../helpers/flow';

const app = createApp();

describe('asynchronous dispatch', () => {
  let running: RunningWorkers | undefined;
  beforeEach(async () => {
    await closeQueues();
    await resetState();
  });
  afterEach(async () => {
    await running?.close();
    running = undefined;
  });

  it('READY persists an outbox row and never dispatches inside the HTTP request', async () => {
    await onlineRider(app);
    const { orderId } = await readyOrder(app);
    // No worker is running: the HTTP request must not have created any offer.
    expect(await prisma.deliveryOffer.count({ where: { orderId } })).toBe(0);
    const outbox = await prisma.outboxEvent.findFirstOrThrow({ where: { aggregateId: orderId } });
    expect(outbox.eventType).toBe('order.ready');

    // Relay publishes each row once (SKIP LOCKED + deterministic jobId).
    await relayOutboxOnce();
    await relayOutboxOnce();
    expect((await prisma.outboxEvent.findUniqueOrThrow({ where: { id: outbox.id } })).status).toBe('PUBLISHED');
    const job = await queues.dispatch().getJob(`outbox-${outbox.id}`);
    expect(job?.data).toEqual({ orderId, trigger: 'ready' });
  });

  it('offers the order to the nearest eligible online rider', async () => {
    const offline = await onlineRider(app, 0.0005); // nearest, but silent > 60s
    const full = await onlineRider(app, 0.001); // next nearest, but at capacity
    const nearest = await onlineRider(app, 0.004);
    const farther = await onlineRider(app, 0.02);
    await ageRiderPing(offline.id, 61_000);
    await prisma.rider.update({ where: { id: full.id }, data: { activeCount: 2 } });

    const { orderId } = await readyOrder(app);
    const result = await dispatchService.runDispatch(orderId);
    expect(result).toMatchObject({ kind: 'offered', riderId: nearest.id });

    const offers = await prisma.deliveryOffer.findMany({ where: { orderId } });
    expect(offers).toHaveLength(1);
    expect(offers[0]!.riderId).toBe(nearest.id);
    expect(offers[0]!.riderId).not.toBe(farther.id);
    // Expiry deadline comes from the database clock: created + 30s.
    const ttl = offers[0]!.expiresAt.getTime() - offers[0]!.createdAt.getTime();
    expect(ttl).toBeGreaterThan(29_000);
    expect(ttl).toBeLessThanOrEqual(30_500);
    const order = await prisma.order.findUniqueOrThrow({ where: { id: orderId } });
    expect(order.dispatchStatus).toBe('OFFERED');
  });

  it('is idempotent: a second run does not create a second offer', async () => {
    await onlineRider(app);
    await onlineRider(app, 0.01);
    const { orderId } = await readyOrder(app);
    expect((await dispatchService.runDispatch(orderId)).kind).toBe('offered');
    expect((await dispatchService.runDispatch(orderId)).kind).toBe('offer_pending');
    expect(await prisma.deliveryOffer.count({ where: { orderId } })).toBe(1);
  });

  it('reports no candidates and schedules a retry when no rider is available', async () => {
    const { orderId } = await readyOrder(app);
    const res = await dispatchService.runDispatch(orderId);
    expect(res.kind).toBe('no_candidates');
    const order = await prisma.order.findUniqueOrThrow({ where: { id: orderId } });
    expect(order.dispatchStatus).toBe('NO_RIDER');
    expect(await prisma.orderEvent.count({ where: { orderId, type: 'dispatch.no_rider_available' } })).toBe(1);
  });

  it('end to end: the worker relays the outbox and creates an offer within seconds', async () => {
    const rider = await onlineRider(app);
    running = await startWorkers({ outboxPollMs: 50 });
    const { orderId } = await readyOrder(app);
    const offer = await waitFor(() => prisma.deliveryOffer.findFirst({ where: { orderId } }), 5_000);
    expect(offer.riderId).toBe(rider.id);
    expect(offer.status).toBe('PENDING');
  });

  it('end to end: retries until a rider comes online', async () => {
    running = await startWorkers({ outboxPollMs: 50 });
    const { orderId } = await readyOrder(app);
    await waitFor(
      async () => (await prisma.order.findUniqueOrThrow({ where: { id: orderId } })).dispatchStatus === 'NO_RIDER',
    );
    const rider = await onlineRider(app);
    const offer = await waitFor(() => prisma.deliveryOffer.findFirst({ where: { orderId } }), 10_000);
    expect(offer.riderId).toBe(rider.id);
  });
});

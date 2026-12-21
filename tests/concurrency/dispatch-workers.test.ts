import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createApp } from '../../src/app';
import { prisma } from '../../src/database/prisma';
import { closeQueues, enqueueDispatch } from '../../src/queues/queues';
import { createDispatchWorker, processDispatchJob } from '../../src/workers/dispatch.worker';
import type { Worker } from 'bullmq';
import { resetState } from '../helpers/db';
import { onlineRider, readyOrder, waitFor } from '../helpers/flow';

const app = createApp();

describe('concurrency: duplicate dispatch processing', () => {
  const workers: Worker[] = [];
  beforeEach(async () => {
    await closeQueues();
    await resetState();
  });
  afterEach(async () => {
    await Promise.all(workers.splice(0).map((w) => w.close()));
  });

  it('20 concurrent executions of the same dispatch job create exactly one offer', async () => {
    for (let i = 0; i < 5; i++) await onlineRider(app, 0.001 * (i + 1));
    const { orderId } = await readyOrder(app);
    const results = await Promise.all(
      Array.from({ length: 20 }, (_, i) => processDispatchJob({ id: `dup-${i}`, data: { orderId, trigger: 'ready' } })),
    );
    expect(results.filter((r) => r === 'offered')).toHaveLength(1);
    expect(results.every((r) => r === 'offered' || r === 'offer_pending')).toBe(true);
    expect(await prisma.deliveryOffer.count({ where: { orderId } })).toBe(1);
    expect(await prisma.deliveryOffer.count({ where: { orderId, status: 'PENDING' } })).toBe(1);
  });

  it('two independent BullMQ workers consuming duplicate jobs produce one offer per order', async () => {
    for (let i = 0; i < 10; i++) await onlineRider(app, 0.001 * (i + 1));
    const orders: string[] = [];
    for (let i = 0; i < 6; i++) orders.push((await readyOrder(app)).orderId);
    workers.push(createDispatchWorker(8), createDispatchWorker(8));
    for (const orderId of orders) {
      for (let d = 0; d < 4; d++)
        await enqueueDispatch({ orderId, trigger: 'recovery' }, { jobId: `dup-${orderId}-${d}` });
    }
    await waitFor(
      async () => (await prisma.deliveryOffer.count({ where: { status: 'PENDING' } })) === orders.length,
      10_000,
    );
    for (const orderId of orders) {
      expect(await prisma.deliveryOffer.count({ where: { orderId } })).toBe(1);
    }
    // No rider holds more pending offers than free capacity.
    const perRider = await prisma.deliveryOffer.groupBy({
      by: ['riderId'],
      where: { status: 'PENDING' },
      _count: true,
    });
    for (const row of perRider) expect(row._count).toBeLessThanOrEqual(2);
  });
});

import { beforeEach, describe, expect, it } from 'vitest';
import { createApp } from '../../src/app';
import { prisma } from '../../src/database/prisma';
import { buildSignatureHeader } from '../../src/modules/payments/webhook-signature';
import { resetState } from '../helpers/db';
import { createCustomer, createRestaurant } from '../helpers/factories';
import { placeOrder } from '../helpers/orders';
import { WEBHOOK_SECRET, sendSignedWebhook, sendWebhook, webhookBody } from '../helpers/payments';

const app = createApp();

describe('concurrency: payment webhook deliveries', () => {
  beforeEach(resetState);

  it('duplicate delivery of the same event is applied exactly once', async () => {
    const c = await createCustomer();
    const r = await createRestaurant();
    const order = (await placeOrder(app, c.token, r.id, { total: 500 })).body;
    const body = webhookBody(order.id, 500, 'evt_dup_seq');
    const statuses: number[] = [];
    for (let i = 0; i < 5; i++) statuses.push((await sendSignedWebhook(app, body)).status);
    expect(statuses).toEqual([200, 409, 409, 409, 409]);
    expect(await prisma.paymentEvent.count()).toBe(1);
  });

  it('30 simultaneous deliveries of one event: one 200, the rest 409, one state change', async () => {
    const c = await createCustomer();
    const r = await createRestaurant();
    const order = (await placeOrder(app, c.token, r.id, { total: 750 })).body;
    const body = webhookBody(order.id, 750, 'evt_parallel');
    const header = buildSignatureHeader(WEBHOOK_SECRET, body);
    const results = await Promise.all(Array.from({ length: 30 }, () => sendWebhook(app, body, header)));
    const codes = results.map((r2) => r2.status).sort();
    expect(codes.filter((s) => s === 200)).toHaveLength(1);
    expect(codes.filter((s) => s === 409)).toHaveLength(29);
    expect(await prisma.paymentEvent.count()).toBe(1);
    expect(await prisma.orderEvent.count({ where: { orderId: order.id, type: 'payment.succeeded' } })).toBe(1);
    const p = await prisma.payment.findUniqueOrThrow({ where: { orderId: order.id } });
    expect(p.status).toBe('SUCCEEDED');
  });

  it('parallel distinct events for the same order still produce one payment transition', async () => {
    const c = await createCustomer();
    const r = await createRestaurant();
    const order = (await placeOrder(app, c.token, r.id, { total: 300 })).body;
    const results = await Promise.all(
      Array.from({ length: 10 }, (_, i) => sendSignedWebhook(app, webhookBody(order.id, 300, `evt_distinct_${i}`))),
    );
    expect(results.every((x) => x.status === 200)).toBe(true);
    expect(results.filter((x) => x.body.status === 'processed')).toHaveLength(1);
    expect(await prisma.orderEvent.count({ where: { orderId: order.id, type: 'payment.succeeded' } })).toBe(1);
  });
});

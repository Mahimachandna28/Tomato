import request from 'supertest';
import type { Express } from 'express';
import { randomUUID } from 'node:crypto';
import { prisma } from '../../src/database/prisma';

export async function placeOrder(
  app: Express,
  customerToken: string,
  restaurantId: string,
  opts: { total?: number; key?: string; delivery?: { lat: number; lng: number } } = {},
) {
  const res = await request(app)
    .post('/api/orders')
    .set('Authorization', `Bearer ${customerToken}`)
    .set('Idempotency-Key', opts.key ?? randomUUID())
    .send({
      restaurant_id: restaurantId,
      items: [{ name: 'Thali', unit_price: opts.total ?? 500, quantity: 1 }],
      ...(opts.delivery ? { delivery: opts.delivery } : {}),
    });
  return res;
}

/** Test fixture only: marks a payment as succeeded without the webhook (webhook has its own tests). */
export async function markPaid(orderId: string) {
  await prisma.$transaction([
    prisma.order.update({ where: { id: orderId }, data: { paymentStatus: 'SUCCEEDED', paidAt: new Date() } }),
    prisma.payment.update({ where: { orderId }, data: { status: 'SUCCEEDED', succeededAt: new Date() } }),
  ]);
}

export function setStatus(app: Express, token: string, orderId: string, status: string, reason?: string) {
  return request(app)
    .post(`/api/orders/${orderId}/status`)
    .set('Authorization', `Bearer ${token}`)
    .send(reason ? { status, reason } : { status });
}

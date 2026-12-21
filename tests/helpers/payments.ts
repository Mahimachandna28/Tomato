import request from 'supertest';
import type { Express } from 'express';
import { randomUUID } from 'node:crypto';
import { buildSignatureHeader } from '../../src/modules/payments/webhook-signature';

export const WEBHOOK_SECRET = 'whsec_aiopen_r2_test';

export function webhookBody(orderId: string, amount: number, id = `evt_${randomUUID()}`, type = 'payment.succeeded') {
  return JSON.stringify({ id, type, data: { order_id: orderId, amount } });
}

export function sendWebhook(app: Express, rawBody: string, signature?: string) {
  const req = request(app).post('/api/payments/webhook').set('Content-Type', 'application/json');
  if (signature !== undefined) req.set('X-Signature', signature);
  return req.send(rawBody);
}

export function sendSignedWebhook(app: Express, rawBody: string, timestamp?: number) {
  return sendWebhook(app, rawBody, buildSignatureHeader(WEBHOOK_SECRET, rawBody, timestamp));
}

export async function payOrder(app: Express, orderId: string, amount: number) {
  const res = await sendSignedWebhook(app, webhookBody(orderId, amount));
  if (res.status !== 200) throw new Error(`payment webhook failed: ${res.status} ${JSON.stringify(res.body)}`);
  return res;
}

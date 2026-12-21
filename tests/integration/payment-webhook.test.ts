import { beforeEach, describe, expect, it } from 'vitest';
import { createApp } from '../../src/app';
import { prisma } from '../../src/database/prisma';
import { buildSignatureHeader } from '../../src/modules/payments/webhook-signature';
import { resetState } from '../helpers/db';
import { createCustomer, createRestaurant } from '../helpers/factories';
import { placeOrder, setStatus } from '../helpers/orders';
import { WEBHOOK_SECRET, sendSignedWebhook, sendWebhook, webhookBody } from '../helpers/payments';

const app = createApp();

async function newOrder(total = 500) {
  const c = await createCustomer();
  const r = await createRestaurant();
  const order = (await placeOrder(app, c.token, r.id, { total })).body;
  return { c, r, order };
}

describe('payment webhook', () => {
  beforeEach(resetState);

  it('processes a correctly signed payment.succeeded event and unlocks acceptance', async () => {
    const { r, order } = await newOrder(500);
    const body = webhookBody(order.id, 500, 'evt_ok_1');
    const res = await sendSignedWebhook(app, body);
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({
      received: true,
      event_id: 'evt_ok_1',
      status: 'processed',
      payment_status: 'SUCCEEDED',
    });

    const db = await prisma.order.findUniqueOrThrow({ where: { id: order.id }, include: { payment: true } });
    expect(db.paymentStatus).toBe('SUCCEEDED');
    expect(db.payment?.status).toBe('SUCCEEDED');
    expect(db.status).toBe('PLACED');

    const accept = await setStatus(app, r.token, order.id, 'ACCEPTED');
    expect(accept.status).toBe(200);
  });

  it('rejects forged, malformed, missing and stale signatures without side effects', async () => {
    const { order } = await newOrder(500);
    const body = webhookBody(order.id, 500, 'evt_forged');
    const now = Math.floor(Date.now() / 1000);

    const forged = await sendWebhook(app, body, buildSignatureHeader('whsec_attacker', body, now));
    expect(forged.status).toBe(401);
    expect(forged.body).toEqual({ success: false, error: { code: 'INVALID_SIGNATURE', message: expect.any(String) } });

    expect((await sendWebhook(app, body)).body.error.code).toBe('SIGNATURE_MISSING');
    expect((await sendWebhook(app, body, 'nonsense')).body.error.code).toBe('SIGNATURE_MALFORMED');
    expect((await sendWebhook(app, body, `t=${now},v1=zz`)).body.error.code).toBe('SIGNATURE_MALFORMED');
    const stale = await sendSignedWebhook(app, body, now - 3600);
    expect(stale.status).toBe(401);
    expect(stale.body.error.code).toBe('TIMESTAMP_OUT_OF_TOLERANCE');

    // Valid signature over a different body (tampered amount) fails.
    const header = buildSignatureHeader(WEBHOOK_SECRET, body, now);
    const tampered = await sendWebhook(app, webhookBody(order.id, 1, 'evt_forged'), header);
    expect(tampered.status).toBe(401);

    // Signature over the same JSON with different whitespace fails: raw bytes matter.
    const spaced = JSON.stringify(JSON.parse(body), null, 1);
    expect((await sendWebhook(app, spaced, header)).status).toBe(401);

    expect(await prisma.paymentEvent.count()).toBe(0);
    const db = await prisma.order.findUniqueOrThrow({ where: { id: order.id } });
    expect(db.paymentStatus).toBe('PENDING');
  });

  it('rejects replayed event ids', async () => {
    const { order } = await newOrder(500);
    const body = webhookBody(order.id, 500, 'evt_replay');
    expect((await sendSignedWebhook(app, body)).status).toBe(200);
    const replay = await sendSignedWebhook(app, body);
    expect(replay.status).toBe(409);
    expect(replay.body.error.code).toBe('DUPLICATE_EVENT');
    expect(await prisma.paymentEvent.count()).toBe(1);
    expect(await prisma.orderEvent.count({ where: { type: 'payment.succeeded' } })).toBe(1);
  });

  it('rejects incorrect amounts and unknown orders', async () => {
    const { order } = await newOrder(500);
    const wrong = await sendSignedWebhook(app, webhookBody(order.id, 499, 'evt_wrong_amount'));
    expect(wrong.status).toBe(422);
    expect(wrong.body.error.code).toBe('AMOUNT_MISMATCH');
    expect((await prisma.order.findUniqueOrThrow({ where: { id: order.id } })).paymentStatus).toBe('PENDING');

    const missing = await sendSignedWebhook(app, webhookBody('order_123', 500, 'evt_missing'));
    expect(missing.status).toBe(404);
    expect(missing.body.error.code).toBe('ORDER_NOT_FOUND');

    const missingUuid = await sendSignedWebhook(app, webhookBody('00000000-0000-4000-8000-000000000000', 500));
    expect(missingUuid.status).toBe(404);
  });

  it('validates the event body after the signature', async () => {
    const body = JSON.stringify({ id: 'evt_bad', type: 'payment.succeeded', data: { amount: 'lots' } });
    const res = await sendSignedWebhook(app, body);
    expect(res.status).toBe(400);
    expect(res.body.error.code).toBe('VALIDATION_ERROR');
  });

  it('treats a second distinct success event for a paid order as an idempotent no-op', async () => {
    const { order } = await newOrder(500);
    expect((await sendSignedWebhook(app, webhookBody(order.id, 500, 'evt_a'))).status).toBe(200);
    const second = await sendSignedWebhook(app, webhookBody(order.id, 500, 'evt_b'));
    expect(second.status).toBe(200);
    expect(second.body.status).toBe('ignored');
    expect(await prisma.orderEvent.count({ where: { type: 'payment.succeeded' } })).toBe(1);
  });
});

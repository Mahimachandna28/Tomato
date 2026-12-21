import request from 'supertest';
import { beforeEach, describe, expect, it } from 'vitest';
import { createApp } from '../../src/app';
import { prisma } from '../../src/database/prisma';
import { resetState } from '../helpers/db';
import { createAdmin, createCustomer, createRestaurant, createRider } from '../helpers/factories';
import { markPaid, placeOrder, setStatus } from '../helpers/orders';

const app = createApp();

describe('orders API and state machine', () => {
  beforeEach(resetState);

  it('creates an order whose JSON includes id, status and total', async () => {
    const c = await createCustomer();
    const r = await createRestaurant();
    const res = await placeOrder(app, c.token, r.id, { total: 500 });
    expect(res.status).toBe(201);
    expect(res.body).toMatchObject({ id: expect.any(String), status: 'PLACED', total: 500, payment_status: 'PENDING' });

    const get = await request(app).get(`/api/orders/${res.body.id}`).set('Authorization', `Bearer ${c.token}`);
    expect(get.status).toBe(200);
    expect(get.body).toMatchObject({ id: res.body.id, status: 'PLACED', total: 500 });
  });

  it('only customers can place orders; validation errors use the standard format', async () => {
    const r = await createRestaurant();
    const rider = await createRider();
    const forbidden = await placeOrder(app, rider.token, r.id);
    expect(forbidden.status).toBe(403);

    const c = await createCustomer();
    const bad = await request(app)
      .post('/api/orders')
      .set('Authorization', `Bearer ${c.token}`)
      .set('Idempotency-Key', 'k-bad')
      .send({ restaurant_id: 'not-a-uuid' });
    expect(bad.status).toBe(400);
    expect(bad.body).toMatchObject({ success: false, error: { code: 'VALIDATION_ERROR' } });

    const missing = await placeOrder(app, c.token, '00000000-0000-4000-8000-000000000000');
    expect(missing.status).toBe(404);
    expect(missing.body.error.code).toBe('RESTAURANT_NOT_FOUND');
  });

  it('prevents cross-customer and cross-restaurant access', async () => {
    const owner = await createCustomer();
    const other = await createCustomer();
    const r = await createRestaurant();
    const otherR = await createRestaurant();
    const order = (await placeOrder(app, owner.token, r.id)).body;

    const peek = await request(app).get(`/api/orders/${order.id}`).set('Authorization', `Bearer ${other.token}`);
    expect(peek.status).toBe(403);
    expect(peek.body.success).toBe(false);
    expect(JSON.stringify(peek.body)).not.toContain(String(order.total));

    const list = await request(app).get('/api/orders').set('Authorization', `Bearer ${other.token}`);
    expect(list.body.orders).toEqual([]);

    await markPaid(order.id);
    const hijack = await setStatus(app, otherR.token, order.id, 'ACCEPTED');
    expect(hijack.status).toBe(403);
    expect(hijack.body.error.code).toBe('FORBIDDEN_OWNERSHIP');
  });

  it('requires a successful payment before ACCEPTED', async () => {
    const c = await createCustomer();
    const r = await createRestaurant();
    const order = (await placeOrder(app, c.token, r.id)).body;

    const early = await setStatus(app, r.token, order.id, 'ACCEPTED');
    expect(early.status).toBe(409);
    expect(early.body.error.code).toBe('PAYMENT_REQUIRED');

    await markPaid(order.id);
    const ok = await setStatus(app, r.token, order.id, 'ACCEPTED');
    expect(ok.status).toBe(200);
    expect(ok.body.status).toBe('ACCEPTED');
  });

  it('rejects illegal transitions and records legal ones in history', async () => {
    const c = await createCustomer();
    const r = await createRestaurant();
    const order = (await placeOrder(app, c.token, r.id)).body;
    await markPaid(order.id);

    expect((await setStatus(app, r.token, order.id, 'READY')).body.error.code).toBe('INVALID_STATUS_TRANSITION');
    expect((await setStatus(app, r.token, order.id, 'DELIVERED')).status).toBe(409);
    expect((await setStatus(app, c.token, order.id, 'ACCEPTED')).status).toBe(403);

    expect((await setStatus(app, r.token, order.id, 'ACCEPTED')).status).toBe(200);
    // Repeating the current status is an idempotent no-op.
    expect((await setStatus(app, r.token, order.id, 'ACCEPTED')).status).toBe(200);
    const ready = await setStatus(app, r.token, order.id, 'READY');
    expect(ready.status).toBe(200);
    expect(ready.body.dispatch_status).toBe('SEARCHING');
    expect((await setStatus(app, r.token, order.id, 'ACCEPTED')).body.error.code).toBe('INVALID_STATUS_TRANSITION');

    // Picking up requires an assigned rider.
    const pick = await setStatus(app, r.token, order.id, 'PICKED_UP');
    expect(pick.status).toBe(409);
    expect(pick.body.error.code).toBe('RIDER_NOT_ASSIGNED');

    const history = await prisma.orderEvent.findMany({ where: { orderId: order.id }, orderBy: { id: 'asc' } });
    expect(history.map((e) => e.toStatus)).toEqual(['PLACED', 'ACCEPTED', 'READY']);

    // READY persisted a transactional outbox row for dispatch.
    const outbox = await prisma.outboxEvent.findMany({ where: { aggregateId: order.id } });
    expect(outbox).toHaveLength(1);
    expect(outbox[0]!.eventType).toBe('order.ready');
  });

  it('applies cancellation rules', async () => {
    const c = await createCustomer();
    const r = await createRestaurant();
    const admin = await createAdmin();

    const o1 = (await placeOrder(app, c.token, r.id)).body;
    const cancel = await setStatus(app, c.token, o1.id, 'CANCELLED', 'changed my mind');
    expect(cancel.status).toBe(200);
    expect(cancel.body).toMatchObject({ status: 'CANCELLED', cancel_reason: 'changed my mind' });
    expect((await setStatus(app, r.token, o1.id, 'ACCEPTED')).status).toBe(409);

    const o2 = (await placeOrder(app, c.token, r.id)).body;
    await markPaid(o2.id);
    await setStatus(app, r.token, o2.id, 'ACCEPTED');
    const late = await setStatus(app, c.token, o2.id, 'CANCELLED');
    expect(late.status).toBe(409);
    expect(late.body.error.code).toBe('CANCELLATION_NOT_ALLOWED');
    await setStatus(app, r.token, o2.id, 'READY');
    expect((await setStatus(app, r.token, o2.id, 'CANCELLED')).status).toBe(409);
    expect((await setStatus(app, admin.token, o2.id, 'CANCELLED')).status).toBe(200);
  });
});

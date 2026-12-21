import request from 'supertest';
import { beforeEach, describe, expect, it } from 'vitest';
import { createApp } from '../../src/app';
import { prisma } from '../../src/database/prisma';
import { resetState } from '../helpers/db';
import { createCustomer, createRestaurant } from '../helpers/factories';
import { placeOrder } from '../helpers/orders';

const app = createApp();

describe('idempotent order creation', () => {
  beforeEach(resetState);

  it('requires the Idempotency-Key header', async () => {
    const c = await createCustomer();
    const r = await createRestaurant();
    const res = await request(app)
      .post('/api/orders')
      .set('Authorization', `Bearer ${c.token}`)
      .send({ restaurant_id: r.id, total: 500 });
    expect(res.status).toBe(400);
    expect(res.body).toEqual({
      success: false,
      error: { code: 'IDEMPOTENCY_KEY_REQUIRED', message: expect.any(String) },
    });
  });

  it('returns the original order for a repeated key instead of creating a new one', async () => {
    const c = await createCustomer();
    const r = await createRestaurant();
    const first = await placeOrder(app, c.token, r.id, { key: 'order-key-1', total: 500 });
    const second = await placeOrder(app, c.token, r.id, { key: 'order-key-1', total: 500 });
    expect(first.status).toBe(201);
    expect(second.status).toBe(201);
    expect(second.headers['idempotent-replayed']).toBe('true');
    expect(second.body.id).toBe(first.body.id);
    expect(second.body).toMatchObject({ status: 'PLACED', total: 500 });
    expect(await prisma.order.count()).toBe(1);
  });

  it('rejects reuse of a key with a different payload', async () => {
    const c = await createCustomer();
    const r = await createRestaurant();
    await placeOrder(app, c.token, r.id, { key: 'k', total: 500 });
    const res = await placeOrder(app, c.token, r.id, { key: 'k', total: 900 });
    expect(res.status).toBe(422);
    expect(res.body.error.code).toBe('IDEMPOTENCY_KEY_REUSED');
    expect(await prisma.order.count()).toBe(1);
  });

  it('scopes keys per customer', async () => {
    const a = await createCustomer();
    const b = await createCustomer();
    const r = await createRestaurant();
    const ra = await placeOrder(app, a.token, r.id, { key: 'shared-key' });
    const rb = await placeOrder(app, b.token, r.id, { key: 'shared-key' });
    expect(ra.body.id).not.toBe(rb.body.id);
    expect(rb.headers['idempotent-replayed']).toBeUndefined();
    expect(await prisma.order.count()).toBe(2);
  });
});

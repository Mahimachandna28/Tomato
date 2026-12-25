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

  it('creates a new order on every request when no Idempotency-Key is sent', async () => {
    const c = await createCustomer();
    const r = await createRestaurant();
    const send = () =>
      request(app)
        .post('/api/orders')
        .set('Authorization', `Bearer ${c.token}`)
        .send({ restaurant_id: r.id, total: 500 });
    const first = await send();
    const second = await send();
    expect(first.status).toBe(201);
    expect(second.status).toBe(201);
    expect(first.headers['idempotent-replayed']).toBeUndefined();
    expect(second.body.id).not.toBe(first.body.id);
    expect(await prisma.order.count()).toBe(2);
    expect(await prisma.idempotencyRecord.count()).toBe(0);
  });

  it('concurrent keyless requests each create their own order', async () => {
    const c = await createCustomer();
    const r = await createRestaurant();
    const results = await Promise.all(
      Array.from({ length: 6 }, () =>
        request(app)
          .post('/api/orders')
          .set('Authorization', `Bearer ${c.token}`)
          .send({ restaurant_id: r.id, total: 500 }),
      ),
    );
    expect(results.map((x) => x.status)).toEqual(Array(6).fill(201));
    expect(new Set(results.map((x) => x.body.id)).size).toBe(6);
    expect(await prisma.order.count()).toBe(6);
  });

  it('rejects a present but invalid key', async () => {
    const c = await createCustomer();
    const r = await createRestaurant();
    const res = await request(app)
      .post('/api/orders')
      .set('Authorization', `Bearer ${c.token}`)
      .set('Idempotency-Key', 'k'.repeat(256))
      .send({ restaurant_id: r.id, total: 500 });
    expect(res.status).toBe(400);
    expect(res.body.error.code).toBe('IDEMPOTENCY_KEY_INVALID');
    expect(await prisma.order.count()).toBe(0);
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

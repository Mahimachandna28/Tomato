import request from 'supertest';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createApp } from '../../src/app';
import { env } from '../../src/config/env';
import { haversineKm } from '../../src/common/utils/geo';
import { prisma } from '../../src/database/prisma';
import { locationStore } from '../../src/modules/riders/location.store';
import { resetState } from '../helpers/db';
import { DELHI } from '../helpers/factories';

const app = createApp();
const post = (body: unknown, headers: Record<string, string> = {}) =>
  request(app)
    .post('/api/eval/actors')
    .set(headers)
    .send(body as object);

describe('POST /api/eval/actors', () => {
  const saved = { mode: env.EVAL_MODE, key: env.EVAL_API_KEY };
  beforeEach(resetState);
  afterEach(() => {
    env.EVAL_MODE = saved.mode;
    env.EVAL_API_KEY = saved.key;
  });

  it('creates real actors with usable tokens and online riders near the point', async () => {
    const res = await post({ riders: 5, restaurants: 2, customers: 3, near: DELHI, rider_capacity: 3 });
    expect(res.status).toBe(201);
    expect(Object.keys(res.body).sort()).toEqual(['customers', 'restaurants', 'riders']);
    expect(res.body.riders).toHaveLength(5);
    expect(res.body.restaurants).toHaveLength(2);
    expect(res.body.customers).toHaveLength(3);
    for (const r of res.body.riders) expect(Object.keys(r).sort()).toEqual(['capacity', 'id', 'token']);
    for (const r of res.body.restaurants) expect(Object.keys(r).sort()).toEqual(['id', 'token']);

    const rider = res.body.riders[0];
    expect(rider.capacity).toBe(3);
    const row = await prisma.rider.findUniqueOrThrow({ where: { id: rider.id } });
    expect(row).toMatchObject({ capacity: 3, activeCount: 0, status: 'ONLINE' });
    expect(await prisma.restaurant.count()).toBe(2);
    expect(await prisma.customer.count()).toBe(3);

    // Riders are in Redis GEO, online, and near the requested point.
    for (const r of res.body.riders) {
      expect(await locationStore.isOnline(r.id)).toBe(true);
      const fix = await locationStore.getFix(r.id);
      expect(haversineKm(fix!, DELHI)).toBeLessThanOrEqual(1.6);
    }
    const nearby = await locationStore.findNearby(DELHI.lat, DELHI.lng, 2, 50);
    expect(nearby.map((n) => n.riderId).sort()).toEqual(res.body.riders.map((r: { id: string }) => r.id).sort());

    // Tokens work against the real API with the right role and identity.
    const ping = await request(app)
      .post(`/api/riders/${rider.id}/location`)
      .set('Authorization', `Bearer ${rider.token}`)
      .send({ lat: DELHI.lat, lng: DELHI.lng });
    expect(ping.status).toBe(200);
    const customer = res.body.customers[0];
    const order = await request(app)
      .post('/api/orders')
      .set('Authorization', `Bearer ${customer.token}`)
      .set('Idempotency-Key', 'eval-order-1')
      .send({ restaurant_id: res.body.restaurants[0].id, total: 250 });
    expect(order.status).toBe(201);
    expect(order.body).toMatchObject({ status: 'PLACED', total: 250 });
    const offers = await request(app)
      .get(`/api/riders/${rider.id}/offers`)
      .set('Authorization', `Bearer ${rider.token}`);
    expect(offers.status).toBe(200);
    expect(offers.body).toEqual({ offers: [] });
  });

  it('defaults rider_capacity and omitted counts', async () => {
    const res = await post({ riders: 1, near: { lat: '28.6', lng: '77.2' } });
    expect(res.status).toBe(201);
    expect(res.body).toMatchObject({ riders: [{ capacity: 2 }], restaurants: [], customers: [] });
  });

  it.each([
    [{ riders: 1 }, 'near'],
    [{ riders: 1, near: { lat: 91, lng: 0 } }, 'near.lat'],
    [{ riders: 1, near: { lat: 0, lng: '' } }, 'near.lng'],
    [{ riders: -1, near: DELHI }, 'riders'],
    [{ riders: 1.5, near: DELHI }, 'riders'],
    [{ riders: 1001, near: DELHI }, 'riders'],
    [{ riders: 1, near: DELHI, rider_capacity: 0 }, 'rider_capacity'],
    [{ riders: 0, restaurants: 0, customers: 0, near: DELHI }, 'riders'],
    [{ riders: 1, near: DELHI, admins: 1 }, ''],
  ])('rejects invalid input %j', async (body, field) => {
    const res = await post(body);
    expect(res.status).toBe(400);
    expect(res.body.success).toBe(false);
    expect(res.body.error.code).toBe('VALIDATION_ERROR');
    if (field) expect(JSON.stringify(res.body.error)).toContain(field);
    expect(await prisma.user.count()).toBe(0);
  });

  it('is not exposed when EVAL_MODE is off', async () => {
    env.EVAL_MODE = false;
    const res = await post({ riders: 1, near: DELHI });
    expect(res.status).toBe(404);
    expect(res.body).toEqual({
      success: false,
      error: { code: 'ROUTE_NOT_FOUND', message: 'Route POST /api/eval/actors not found' },
    });
    expect(await prisma.user.count()).toBe(0);
  });

  it('requires X-Eval-Key when EVAL_API_KEY is configured', async () => {
    env.EVAL_API_KEY = 'eval-secret-123';
    expect((await post({ riders: 1, near: DELHI })).status).toBe(401);
    expect((await post({ riders: 1, near: DELHI }, { 'X-Eval-Key': 'wrong' })).body.error.code).toBe(
      'EVAL_KEY_INVALID',
    );
    expect((await post({ riders: 1, near: DELHI }, { 'X-Eval-Key': 'eval-secret-123' })).status).toBe(201);
  });

  it('creates a large batch quickly in one round trip', async () => {
    const started = Date.now();
    const res = await post({ riders: 100, restaurants: 20, customers: 100, near: DELHI });
    expect(res.status).toBe(201);
    expect(await prisma.rider.count({ where: { status: 'ONLINE' } })).toBe(100);
    expect(await locationStore.onlineCount()).toBe(100);
    expect(Date.now() - started).toBeLessThan(10_000);
  });
});

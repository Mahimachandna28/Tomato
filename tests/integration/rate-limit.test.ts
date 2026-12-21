import request from 'supertest';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createApp } from '../../src/app';
import { env } from '../../src/config/env';
import { consume } from '../../src/middleware/rate-limit';
import { resetState } from '../helpers/db';
import { createCustomer, createRestaurant, createRider, DELHI } from '../helpers/factories';
import { ping } from '../helpers/location';
import { placeOrder } from '../helpers/orders';

const app = createApp();
const login = () => request(app).post('/api/auth/login').send({ email: 'nobody@test.io', password: 'wrong-password' });

describe('Redis rate limiting', () => {
  const saved = { ...env };
  beforeEach(async () => {
    await resetState();
    env.RATE_LIMIT_ENABLED = true;
  });
  afterEach(() => {
    Object.assign(env, saved);
  });

  it('limits login attempts per IP with a 429 in the standard error format', async () => {
    env.RATE_LIMIT_AUTH_PER_MIN = 3;
    for (let i = 0; i < 3; i++) {
      const res = await login();
      expect(res.status).toBe(401);
      expect(res.headers['ratelimit-limit']).toBe('3');
      expect(res.headers['ratelimit-remaining']).toBe(String(2 - i));
    }
    const blocked = await login();
    expect(blocked.status).toBe(429);
    expect(blocked.body).toMatchObject({
      success: false,
      error: { code: 'RATE_LIMITED', message: expect.stringContaining('auth') },
    });
    expect(Number(blocked.headers['retry-after'])).toBeGreaterThanOrEqual(1);
    expect(blocked.headers['ratelimit-remaining']).toBe('0');
  });

  it('limits GPS pings per rider, independently for each rider', async () => {
    env.RATE_LIMIT_LOCATION_PER_MIN = 2;
    const a = await createRider();
    const b = await createRider();
    expect((await ping(app, a.id, a.token, DELHI.lat, DELHI.lng)).status).toBe(200);
    expect((await ping(app, a.id, a.token, DELHI.lat, DELHI.lng)).status).toBe(200);
    expect((await ping(app, a.id, a.token, DELHI.lat, DELHI.lng)).status).toBe(429);
    expect((await ping(app, b.id, b.token, DELHI.lat, DELHI.lng)).status).toBe(200);
  });

  it('limits order creation per customer', async () => {
    env.RATE_LIMIT_ORDER_CREATE_PER_MIN = 2;
    const restaurant = await createRestaurant();
    const c1 = await createCustomer();
    const c2 = await createCustomer();
    expect((await placeOrder(app, c1.token, restaurant.id)).status).toBe(201);
    expect((await placeOrder(app, c1.token, restaurant.id)).status).toBe(201);
    const third = await placeOrder(app, c1.token, restaurant.id);
    expect(third.status).toBe(429);
    expect(third.body.error.code).toBe('RATE_LIMITED');
    expect((await placeOrder(app, c2.token, restaurant.id)).status).toBe(201);
  });

  it('applies a general per-IP limit across the API', async () => {
    env.RATE_LIMIT_GENERAL_PER_MIN = 5;
    const c = await createCustomer();
    const codes = [];
    for (let i = 0; i < 7; i++) {
      codes.push((await request(app).get('/api/orders').set('Authorization', `Bearer ${c.token}`)).status);
    }
    expect(codes).toEqual([200, 200, 200, 200, 200, 429, 429]);
    // Health checks are never limited.
    expect((await request(app).get('/health')).status).toBe(200);
  });

  it('is atomic under concurrency: exactly `limit` of 50 parallel requests pass', async () => {
    const results = await Promise.all(Array.from({ length: 50 }, () => consume('race', 'k', 10)));
    expect(results.filter((r) => r.allowed)).toHaveLength(10);
  });

  it('slides: capacity returns as the previous window ages out', async () => {
    const windowMs = 1000;
    expect((await consume('slide', 'k', 2, windowMs)).allowed).toBe(true);
    expect((await consume('slide', 'k', 2, windowMs)).allowed).toBe(true);
    expect((await consume('slide', 'k', 2, windowMs)).allowed).toBe(false);
    await new Promise((r) => setTimeout(r, 2100)); // two full windows later
    expect((await consume('slide', 'k', 2, windowMs)).allowed).toBe(true);
  });

  it('sends no rate-limit headers when disabled', async () => {
    env.RATE_LIMIT_ENABLED = false;
    env.RATE_LIMIT_AUTH_PER_MIN = 1;
    for (let i = 0; i < 3; i++) {
      const res = await login();
      expect(res.status).toBe(401);
      expect(res.headers['ratelimit-limit']).toBeUndefined();
    }
  });
});

import type { AddressInfo } from 'node:net';
import type { Server } from 'node:http';
import request from 'supertest';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createApp } from '../../src/app';
import { env } from '../../src/config/env';
import { closeQueues } from '../../src/queues/queues';
import { resetState } from '../helpers/db';
import { createCustomer, createRestaurant } from '../helpers/factories';
import { placeOrder } from '../helpers/orders';
import { openSse } from '../helpers/sse';

// The deployed frontend (Vercel) calls the API (Render) from another origin.
const FRONTEND = 'https://tomato-live.vercel.app';
const OTHER = 'https://evil.example.com';

const previous = env.CORS_ORIGINS;
env.CORS_ORIGINS = `${FRONTEND}, http://localhost:5173`;
const app = createApp();
env.CORS_ORIGINS = previous;

let server: Server;
let base: string;

beforeAll(async () => {
  server = app.listen(0);
  await new Promise((r) => server.once('listening', r));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterAll(async () => {
  server.closeAllConnections();
  await new Promise((r) => server.close(r));
});

describe('cross-origin frontend (CORS_ORIGINS allowlist)', () => {
  beforeEach(async () => {
    await closeQueues();
    await resetState();
  });

  it('answers the preflight for order creation with Authorization and Idempotency-Key', async () => {
    const res = await request(app)
      .options('/api/orders')
      .set('Origin', FRONTEND)
      .set('Access-Control-Request-Method', 'POST')
      .set('Access-Control-Request-Headers', 'authorization,content-type,idempotency-key');
    expect(res.status).toBe(204);
    expect(res.headers['access-control-allow-origin']).toBe(FRONTEND);
    expect(res.headers['access-control-allow-methods']).toContain('POST');
    expect(res.headers['access-control-allow-headers']).toMatch(/idempotency-key/i);
    expect(res.headers['access-control-allow-credentials']).toBeUndefined();
  });

  it('places an order cross-origin, unchanged contract, with the replay header readable', async () => {
    const customer = await createCustomer();
    const restaurant = await createRestaurant();
    const key = 'cors-order-key-1';
    const send = () =>
      request(app)
        .post('/api/orders')
        .set('Origin', FRONTEND)
        .set('Authorization', `Bearer ${customer.token}`)
        .set('Idempotency-Key', key)
        .send({ restaurant_id: restaurant.id, items: [{ name: 'Thali', unit_price: 300, quantity: 1 }] });
    const first = await send();
    expect(first.status).toBe(201);
    expect(first.headers['access-control-allow-origin']).toBe(FRONTEND);
    const replay = await send();
    expect(replay.status).toBe(201);
    expect(replay.body.id).toBe(first.body.id);
    expect(replay.headers['idempotent-replayed']).toBe('true');
    expect(replay.headers['access-control-expose-headers']).toMatch(/Idempotent-Replayed/);
  });

  it('streams SSE tracking to the allowed origin', async () => {
    const customer = await createCustomer();
    const restaurant = await createRestaurant();
    const order = (await placeOrder(app, customer.token, restaurant.id)).body;
    const conn = await openSse(base, `/api/orders/${order.id}/track?access_token=${customer.token}`, {
      Origin: FRONTEND,
    });
    try {
      expect(conn.status).toBe(200);
      expect(conn.headers['access-control-allow-origin']).toBe(FRONTEND);
      expect(conn.headers['content-type']).toMatch(/text\/event-stream/);
      const snapshot = await conn.waitFor((e) => e.event === 'snapshot');
      expect((snapshot.data as { order: { id: string } }).order.id).toBe(order.id);
    } finally {
      conn.close();
    }
  });

  it('does not grant other origins access', async () => {
    const pre = await request(app)
      .options('/api/orders')
      .set('Origin', OTHER)
      .set('Access-Control-Request-Method', 'POST')
      .set('Access-Control-Request-Headers', 'authorization,content-type');
    expect(pre.headers['access-control-allow-origin']).toBeUndefined();
    const health = await request(app).get('/health').set('Origin', OTHER);
    expect(health.headers['access-control-allow-origin']).toBeUndefined();
  });
});

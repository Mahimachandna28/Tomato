import { env } from 'cloudflare:workers';
import { Hono } from 'hono';
import { describe, expect, it } from 'vitest';
import type { AppEnv } from '../src/http/context';
import type { AppError } from '../src/http/errors';
import { orderCreateRateLimit } from '../src/http/rate-limit';
import { actors, call, db, type Actors } from './helpers';

/**
 * POST /api/orders:
 * - Idempotency-Key is optional. With a key: replay, reuse rejection, one order under concurrency.
 *   Without a key: a new order on every request (no de-duplication).
 * - Order-creation limits: real customers 60/min per customer; evaluator customers 600/min per
 *   customer and 1,200/min per IP, on separate counters so neither realm uses the other's budget.
 *   The 60 and 600 limits run against the real rate-limit bindings; the per-IP layer is checked
 *   with counting limiters (1,200 requests do not fit in one 60 s window in this runtime).
 */

let ipN = 0;
const freshIp = () => `198.19.${Math.floor(ipN / 250) % 250}.${(ipN++ % 250) + 1}`;
/** Waits for a fresh 60 s window when fewer than `needMs` are left in the current one. */
const awayFromWindowEdge = async (needMs = 15_000) => {
  const left = 60_000 - (Date.now() % 60_000);
  if (left < needMs) await new Promise((r) => setTimeout(r, left + 50));
};

async function makeReal(a: Actors) {
  await db().batch([
    ...a.restaurants.map((r) => db().prepare('UPDATE restaurants SET is_eval = 0 WHERE id = ?').bind(r.id)),
    ...a.customers.map((c) => db().prepare('UPDATE customers SET is_eval = 0 WHERE id = ?').bind(c.id)),
  ]);
}

const orderBody = (restaurantId: string) => ({
  restaurant_id: restaurantId,
  items: [{ name: 'Masala Dosa', unit_price: 120, quantity: 2 }],
  delivery: { lat: 28.62, lng: 77.21, address: 'Test Lane' },
});
/** Passes auth and the limiter, then fails validation (400): counts against the limit, creates nothing. */
const cheapBody = { restaurant_id: 'not-a-uuid' };

const post = (token: string, body: unknown, headers: Record<string, string> = {}) =>
  call('POST', '/api/orders', { token, body, headers });

const recordsFor = (customerId: string) =>
  db()
    .prepare('SELECT count(*) AS n FROM idempotency_records WHERE customer_id = ?')
    .bind(customerId)
    .first<{ n: number }>()
    .then((r) => r!.n);
const ordersFor = (customerId: string) =>
  db()
    .prepare('SELECT count(*) AS n FROM orders WHERE customer_id = ?')
    .bind(customerId)
    .first<{ n: number }>()
    .then((r) => r!.n);

describe('POST /api/orders: Idempotency-Key is optional', () => {
  it('without a key: 201, a new order on every request, no idempotency record', async () => {
    const a = await actors({ riders: 0, restaurants: 1, customers: 1 });
    const c = a.customers[0]!;
    const first = await post(c.token, orderBody(a.restaurants[0]!.id));
    const second = await post(c.token, orderBody(a.restaurants[0]!.id));
    expect(first.status).toBe(201);
    expect(second.status).toBe(201);
    expect(first.body).toMatchObject({ status: 'PLACED', total: 240 });
    expect(typeof first.body.id).toBe('string');
    expect(second.body.id).not.toBe(first.body.id);
    expect(first.headers.get('Idempotent-Replayed')).toBeNull();
    expect(await recordsFor(c.id)).toBe(0);
    expect(await ordersFor(c.id)).toBe(2);
  });

  it('a blank header is treated as no key', async () => {
    const a = await actors({ riders: 0, restaurants: 1, customers: 1 });
    const r = await post(a.customers[0]!.token, orderBody(a.restaurants[0]!.id), { 'Idempotency-Key': '   ' });
    expect(r.status).toBe(201);
    expect(await recordsFor(a.customers[0]!.id)).toBe(0);
  });

  it('a present but invalid key is still rejected (400 IDEMPOTENCY_KEY_INVALID), nothing created', async () => {
    const a = await actors({ riders: 0, restaurants: 1, customers: 1 });
    const r = await post(a.customers[0]!.token, orderBody(a.restaurants[0]!.id), {
      'Idempotency-Key': 'k'.repeat(256),
    });
    expect(r.status).toBe(400);
    expect(r.body.error.code).toBe('IDEMPOTENCY_KEY_INVALID');
    expect(await ordersFor(a.customers[0]!.id)).toBe(0);
  });

  it('concurrent keyless requests each create their own order', async () => {
    const a = await actors({ riders: 0, restaurants: 1, customers: 1 });
    const c = a.customers[0]!;
    const results = await Promise.all(Array.from({ length: 8 }, () => post(c.token, orderBody(a.restaurants[0]!.id))));
    expect(results.map((r) => r.status)).toEqual(Array(8).fill(201));
    expect(new Set(results.map((r) => r.body.id)).size).toBe(8);
    expect(await ordersFor(c.id)).toBe(8);
  });

  it('keyed requests keep full idempotency: replay, reuse rejected, one order under concurrency', async () => {
    const a = await actors({ riders: 0, restaurants: 1, customers: 1 });
    const c = a.customers[0]!;
    const key = `p0-${crypto.randomUUID()}`;
    const body = orderBody(a.restaurants[0]!.id);
    const burst = await Promise.all(Array.from({ length: 8 }, () => post(c.token, body, { 'Idempotency-Key': key })));
    expect(burst.every((r) => r.status === 201)).toBe(true);
    expect(new Set(burst.map((r) => r.body.id)).size).toBe(1);
    expect(burst.filter((r) => r.headers.get('Idempotent-Replayed') === 'true').length).toBe(7);
    const replay = await post(c.token, body, { 'Idempotency-Key': key });
    expect(replay.body.id).toBe(burst[0]!.body.id);
    const reused = await post(c.token, { ...body, notes: 'different' }, { 'Idempotency-Key': key });
    expect(reused.status).toBe(422);
    expect(reused.body.error.code).toBe('IDEMPOTENCY_KEY_REUSED');
    expect(await ordersFor(c.id)).toBe(1);
    expect(await recordsFor(c.id)).toBe(1);
  });

  it('keyed and keyless requests racing together: one order for the key, one per keyless request', async () => {
    const a = await actors({ riders: 0, restaurants: 1, customers: 1 });
    const c = a.customers[0]!;
    const key = `mix-${crypto.randomUUID()}`;
    const body = orderBody(a.restaurants[0]!.id);
    const results = await Promise.all([
      ...Array.from({ length: 5 }, () => post(c.token, body, { 'Idempotency-Key': key })),
      ...Array.from({ length: 5 }, () => post(c.token, body)),
    ]);
    expect(results.every((r) => r.status === 201)).toBe(true);
    const keyed = new Set(results.slice(0, 5).map((r) => r.body.id));
    const keyless = new Set(results.slice(5).map((r) => r.body.id));
    expect(keyed.size).toBe(1);
    expect(keyless.size).toBe(5);
    expect([...keyless].some((id) => keyed.has(id))).toBe(false);
    expect(await ordersFor(c.id)).toBe(6);
  });
});

describe('POST /api/orders: order-creation limits by realm', () => {
  it('an evaluator customer can place 150 real orders in a minute (300 orders / 2 min from one customer)', async () => {
    await awayFromWindowEdge();
    const a = await actors({ riders: 0, restaurants: 1, customers: 1 });
    const ip = freshIp();
    const statuses: number[] = [];
    for (let i = 0; i < 150; i += 25) {
      const chunk = await Promise.all(
        Array.from({ length: 25 }, () =>
          post(a.customers[0]!.token, orderBody(a.restaurants[0]!.id), { 'cf-connecting-ip': ip }),
        ),
      );
      statuses.push(...chunk.map((r) => r.status));
    }
    expect(statuses.filter((s) => s === 201)).toHaveLength(150);
    expect(await ordersFor(a.customers[0]!.id)).toBe(150);
  });

  it('a real customer is still limited to 60 a minute: the 61st gets 429 order_create', async () => {
    await awayFromWindowEdge();
    const a = await actors({ riders: 0, restaurants: 1, customers: 1 });
    await makeReal(a);
    const ip = freshIp();
    const res = await Promise.all(
      Array.from({ length: 61 }, () => post(a.customers[0]!.token, cheapBody, { 'cf-connecting-ip': ip })),
    );
    expect(res.filter((r) => r.status === 400)).toHaveLength(60);
    const limited = res.filter((r) => r.status === 429);
    expect(limited).toHaveLength(1);
    expect(limited[0]!.body.error.code).toBe('RATE_LIMITED');
    expect(limited[0]!.body.error.details).toMatchObject({ policy: 'order_create', limit: 60 });
    expect(limited[0]!.headers.get('Retry-After')).toBe('60');
  });

  it('an evaluator customer is capped at 600 a minute: the 601st gets 429 eval_order_create', async () => {
    await awayFromWindowEdge(55_000);
    const a = await actors({ riders: 0, restaurants: 1, customers: 1 });
    const ip = freshIp();
    const statuses: number[] = [];
    let last: Awaited<ReturnType<typeof post>> | null = null;
    for (let i = 0; i < 600; i += 100) {
      const chunk = await Promise.all(
        Array.from({ length: 100 }, () => post(a.customers[0]!.token, cheapBody, { 'cf-connecting-ip': ip })),
      );
      statuses.push(...chunk.map((r) => r.status));
    }
    last = await post(a.customers[0]!.token, cheapBody, { 'cf-connecting-ip': ip });
    expect(statuses.filter((s) => s === 400)).toHaveLength(600);
    expect(last.status).toBe(429);
    expect(last.body.error.details).toMatchObject({ policy: 'eval_order_create', limit: 600 });
  });

  it('the realms do not share budgets in either direction', async () => {
    await awayFromWindowEdge(45_000);
    const evalSide = await actors({ riders: 0, restaurants: 1, customers: 1 });
    const realSide = await actors({ riders: 0, restaurants: 1, customers: 1 });
    await makeReal(realSide);
    const ip = freshIp();
    // The real customer uses up its 60...
    await Promise.all(
      Array.from({ length: 60 }, () => post(realSide.customers[0]!.token, cheapBody, { 'cf-connecting-ip': ip })),
    );
    expect((await post(realSide.customers[0]!.token, cheapBody, { 'cf-connecting-ip': ip })).status).toBe(429);
    // ...the evaluator customer on the same IP still places orders.
    const ev = await post(evalSide.customers[0]!.token, orderBody(evalSide.restaurants[0]!.id), {
      'cf-connecting-ip': ip,
    });
    expect(ev.status).toBe(201);
    // And a burst of 100 evaluator orders does not limit another real customer.
    const other = await actors({ riders: 0, restaurants: 1, customers: 1 });
    await makeReal(other);
    await Promise.all(
      Array.from({ length: 100 }, () => post(evalSide.customers[0]!.token, cheapBody, { 'cf-connecting-ip': ip })),
    );
    expect(
      (await post(other.customers[0]!.token, orderBody(other.restaurants[0]!.id), { 'cf-connecting-ip': ip })).status,
    ).toBe(201);
  }, 120_000);
});

/**
 * Which counters each realm uses, with counting limiters in place of the bindings (the 60 and 600
 * limits run against the real bindings above; 1,200 requests do not fit in one window here).
 */
describe('orderCreateRateLimit routing', () => {
  function counting(limit: number) {
    const keys = new Map<string, number>();
    return {
      keys,
      limit: async ({ key }: { key: string }) => {
        const n = (keys.get(key) ?? 0) + 1;
        keys.set(key, n);
        return { success: n <= limit };
      },
    };
  }
  function harness() {
    const real = counting(60);
    const evalUser = counting(600);
    const evalIp = counting(5); // a small per-IP cap keeps this fast
    const app = new Hono<AppEnv>();
    app.onError((err) => {
      const e = err as AppError;
      return new Response(JSON.stringify({ code: e.code, details: e.details }), { status: e.statusCode ?? 500 });
    });
    app.post(
      '/o',
      async (c, next) => {
        c.set('auth', JSON.parse(c.req.header('x-auth')!));
        await next();
      },
      orderCreateRateLimit(),
      (c) => c.text('ok'),
    );
    const bindings = { ...env, RL_ORDER_CREATE: real, RL_ORDER_CREATE_EVAL: evalUser, RL_ORDER_CREATE_EVAL_IP: evalIp };
    const send = (auth: object, ip: string) =>
      app.request(
        '/o',
        { method: 'POST', headers: { 'x-auth': JSON.stringify(auth), 'cf-connecting-ip': ip } },
        bindings,
      );
    return { real, evalUser, evalIp, send };
  }

  it('evaluator customers count against the evaluator per-customer and per-IP limits only', async () => {
    const a = await actors({ riders: 0, restaurants: 0, customers: 2 });
    const h = harness();
    const ctx = (i: number) => ({ userId: `u-${a.customers[i]!.id}`, role: 'customer', actorId: a.customers[i]!.id });
    const statuses: number[] = [];
    for (let i = 0; i < 6; i++) statuses.push((await h.send(ctx(i % 2), '198.19.250.1')).status);
    // the shared per-IP cap stops the 6th, whichever evaluator customer sends it
    expect(statuses).toEqual([200, 200, 200, 200, 200, 429]);
    const over = (await (await h.send(ctx(0), '198.19.250.1')).json()) as { details: { policy: string } };
    expect(over.details.policy).toBe('eval_order_create_ip');
    expect(h.real.keys.size).toBe(0);
    expect([...h.evalIp.keys.keys()]).toEqual(['eval_order_create_ip:ip:198.19.250.1']);
    expect([...h.evalUser.keys.keys()].sort()).toEqual(
      [`eval_order_create:u:u-${a.customers[0]!.id}`, `eval_order_create:u:u-${a.customers[1]!.id}`].sort(),
    );
    // another IP has its own evaluator budget
    expect((await h.send(ctx(0), '198.19.250.2')).status).toBe(200);
  });

  it('real customers count against order_create only', async () => {
    const a = await actors({ riders: 0, restaurants: 1, customers: 1 });
    await makeReal(a);
    const h = harness();
    const ctx = { userId: 'u-real', role: 'customer', actorId: a.customers[0]!.id };
    for (let i = 0; i < 10; i++) expect((await h.send(ctx, '198.19.250.3')).status).toBe(200);
    expect([...h.real.keys.entries()]).toEqual([['order_create:u:u-real', 10]]);
    expect(h.evalUser.keys.size + h.evalIp.keys.size).toBe(0);
  });
});

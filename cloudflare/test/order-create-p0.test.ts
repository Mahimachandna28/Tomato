import { describe, expect, it } from 'vitest';
import { actors, call, db, type Actors } from './helpers';

/**
 * POST /api/orders:
 * - Idempotency-Key is optional. With a key: replay, reuse rejection, one order under concurrency.
 *   Without a key: a new order on every request (no de-duplication).
 * - Order-creation limits: real customers 60/min per customer (Workers binding); evaluator
 *   customers 600/min per customer and 1,200/min per IP (exact D1 counters), on separate
 *   counters so neither realm uses the other's budget.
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
  }, 150_000);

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

/** Exact D1 counters for evaluator order creation (rate_limit_windows); real customers never touch them. */
describe('evaluator order limits are exact D1 counters', () => {
  const windowStart = () => Date.now() - (Date.now() % 60_000);
  const counter = (key: string) =>
    db()
      .prepare('SELECT count FROM rate_limit_windows WHERE key = ? AND window_start = ?')
      .bind(key, windowStart())
      .first<{ count: number }>()
      .then((r) => r?.count ?? 0);
  const seed = (key: string, count: number) =>
    db()
      .prepare(
        'INSERT INTO rate_limit_windows (key, window_start, count) VALUES (?, ?, ?) ON CONFLICT (key, window_start) DO UPDATE SET count = excluded.count',
      )
      .bind(key, windowStart(), count)
      .run();
  const userIdOf = async (customerId: string) =>
    (await db().prepare('SELECT user_id FROM customers WHERE id = ?').bind(customerId).first<{ user_id: string }>())!
      .user_id;

  it('each evaluator request counts once per customer and once per IP', async () => {
    await awayFromWindowEdge();
    const a = await actors({ riders: 0, restaurants: 0, customers: 2 });
    const ip = freshIp();
    for (let i = 0; i < 3; i++) await post(a.customers[0]!.token, cheapBody, { 'cf-connecting-ip': ip });
    await post(a.customers[1]!.token, cheapBody, { 'cf-connecting-ip': ip });
    expect(await counter(`eval_order_create:u:${await userIdOf(a.customers[0]!.id)}`)).toBe(3);
    expect(await counter(`eval_order_create:u:${await userIdOf(a.customers[1]!.id)}`)).toBe(1);
    expect(await counter(`eval_order_create_ip:ip:${ip}`)).toBe(4);
  });

  it('the 1,200-a-minute per-IP cap is exact and shared by evaluator customers; another IP is unaffected', async () => {
    await awayFromWindowEdge();
    const a = await actors({ riders: 0, restaurants: 0, customers: 2 });
    const ip = freshIp();
    await seed(`eval_order_create_ip:ip:${ip}`, 1198);
    expect((await post(a.customers[0]!.token, cheapBody, { 'cf-connecting-ip': ip })).status).toBe(400); // 1,199
    expect((await post(a.customers[1]!.token, cheapBody, { 'cf-connecting-ip': ip })).status).toBe(400); // 1,200
    const over = await post(a.customers[0]!.token, cheapBody, { 'cf-connecting-ip': ip }); // 1,201
    expect(over.status).toBe(429);
    expect(over.body.error.details).toMatchObject({ policy: 'eval_order_create_ip', limit: 1200 });
    expect(over.headers.get('Retry-After')).toBe('60');
    expect((await post(a.customers[0]!.token, cheapBody, { 'cf-connecting-ip': freshIp() })).status).toBe(400);
  });

  it('the 600-a-minute per-customer cap is exact; another evaluator customer is unaffected', async () => {
    await awayFromWindowEdge();
    const a = await actors({ riders: 0, restaurants: 0, customers: 2 });
    const ip = freshIp();
    await seed(`eval_order_create:u:${await userIdOf(a.customers[0]!.id)}`, 599);
    expect((await post(a.customers[0]!.token, cheapBody, { 'cf-connecting-ip': ip })).status).toBe(400); // 600
    const over = await post(a.customers[0]!.token, cheapBody, { 'cf-connecting-ip': ip }); // 601
    expect(over.status).toBe(429);
    expect(over.body.error.details).toMatchObject({ policy: 'eval_order_create', limit: 600 });
    expect((await post(a.customers[1]!.token, cheapBody, { 'cf-connecting-ip': ip })).status).toBe(400);
  });

  it('real customers do not touch the evaluator counters', async () => {
    await awayFromWindowEdge();
    const a = await actors({ riders: 0, restaurants: 1, customers: 1 });
    await makeReal(a);
    const ip = freshIp();
    for (let i = 0; i < 5; i++) await post(a.customers[0]!.token, cheapBody, { 'cf-connecting-ip': ip });
    expect(await counter(`eval_order_create:u:${await userIdOf(a.customers[0]!.id)}`)).toBe(0);
    expect(await counter(`eval_order_create_ip:ip:${ip}`)).toBe(0);
    // their own limit is an exact D1 counter too
    expect(await counter(`order_create:u:${await userIdOf(a.customers[0]!.id)}`)).toBe(5);
  });

  it('the real-customer 60-a-minute limit is exact; another customer is unaffected', async () => {
    await awayFromWindowEdge();
    const a = await actors({ riders: 0, restaurants: 1, customers: 2 });
    await makeReal(a);
    await seed(`order_create:u:${await userIdOf(a.customers[0]!.id)}`, 59);
    expect((await post(a.customers[0]!.token, cheapBody)).status).toBe(400); // 60th: allowed (bad body)
    const over = await post(a.customers[0]!.token, cheapBody); // 61st
    expect(over.status).toBe(429);
    expect(over.body.error.details).toMatchObject({ policy: 'order_create', limit: 60 });
    expect((await post(a.customers[1]!.token, cheapBody)).status).toBe(400);
  });
});

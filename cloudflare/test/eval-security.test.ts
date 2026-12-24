import { env } from 'cloudflare:workers';
import { describe, expect, it } from 'vitest';
import { signAccessToken } from '../src/auth/jwt';
import { loadConfig } from '../src/env';
import { reserveDailyActors } from '../src/eval/service';
import { STRICT_WINDOW_MS } from '../src/http/rate-limit';
import {
  actors,
  call,
  db,
  NEAR,
  offersOf,
  parkAllRiders,
  pay,
  place,
  placeOrder,
  readyOrder,
  setStatus,
  waitFor,
  waitForOffer,
} from './helpers';

/**
 * Security fixes for the evaluator hooks:
 * - /api/eval/actors keeps the challenge contract (no key) but is rate limited and capped per day;
 * - evaluator actors and real actors live in separate realms (ordering, dispatch, order access);
 * - the simulated payment works only for evaluator-owned orders and admins.
 */

let ipN = 0;
/** Waits out the last 10 s of a fixed window so a burst is counted in one window. */
const awayFromWindowEdge = async () => {
  const left = STRICT_WINDOW_MS - (Date.now() % STRICT_WINDOW_MS);
  if (left < 10_000) await new Promise((r) => setTimeout(r, left + 50));
};
const freshIp = () => `198.18.${Math.floor(ipN / 250)}.${(ipN++ % 250) + 1}`;

async function admin(): Promise<string> {
  const id = crypto.randomUUID();
  await env.DB.prepare(
    "INSERT INTO users (id, email, password_hash, role, name, created_at, updated_at) VALUES (?, ?, 'disabled$token-only', 'admin', 'Sec Admin', 0, 0)",
  )
    .bind(id, `sec-admin-${id}@test.local`)
    .run();
  const conf = loadConfig(env);
  return (
    await signAccessToken(
      { userId: id, role: 'admin' },
      { secret: conf.jwtSecret!, issuer: conf.jwtIssuer, expiresInSeconds: 600 },
    )
  ).token;
}

/** A REAL actor, signed up through the normal registration endpoint. */
async function register(role: 'customer' | 'restaurant' | 'rider', extra: Record<string, unknown> = {}) {
  const r = await call('POST', '/api/auth/register', {
    headers: { 'cf-connecting-ip': freshIp() },
    body: {
      role,
      email: `real-${role}-${crypto.randomUUID()}@example.com`,
      password: 'Sup3rSecret!',
      name: `Real ${role}`,
      ...extra,
    },
  });
  expect(r.status, JSON.stringify(r.body)).toBe(201);
  return { id: r.body.user.actor_id as string, token: r.body.token as string };
}

const realRestaurant = () =>
  register('restaurant', { lat: NEAR.lat, lng: NEAR.lng, address: 'Real Kitchen, CP', prep_minutes: 10 });
const realm = async (table: 'riders' | 'restaurants' | 'customers', id: string) =>
  (await db().prepare(`SELECT is_eval FROM ${table} WHERE id = ?`).bind(id).first<{ is_eval: number }>())!.is_eval;
const orderRow = (id: string) =>
  db()
    .prepare('SELECT status, payment_status, dispatch_status, assigned_rider_id FROM orders WHERE id = ?')
    .bind(id)
    .first<{ status: string; payment_status: string; dispatch_status: string; assigned_rider_id: string | null }>();

describe('evaluator compatibility (challenge contract unchanged)', () => {
  it('POST /api/eval/actors needs no key and returns exactly the challenge shape', async () => {
    const r = await call('POST', '/api/eval/actors', {
      headers: { 'cf-connecting-ip': freshIp() },
      body: { riders: 100, restaurants: 10, customers: 100, near: { lat: 28.6139, lng: 77.209 }, rider_capacity: 2 },
    });
    expect(r.status).toBe(201);
    expect(Object.keys(r.body).sort()).toEqual(['customers', 'restaurants', 'riders']);
    expect(r.body.riders).toHaveLength(100);
    expect(r.body.restaurants).toHaveLength(10);
    expect(r.body.customers).toHaveLength(100);
    expect(Object.keys(r.body.riders[0]).sort()).toEqual(['capacity', 'id', 'token']);
    expect(r.body.riders[0].capacity).toBe(2);
    expect(Object.keys(r.body.restaurants[0]).sort()).toEqual(['id', 'token']);
    expect(Object.keys(r.body.customers[0]).sort()).toEqual(['id', 'token']);
    // the tokens are usable, and every actor is flagged as an evaluator actor
    expect(
      (await call('GET', `/api/riders/${r.body.riders[0].id}/offers`, { token: r.body.riders[0].token })).status,
    ).toBe(200);
    expect(await realm('riders', r.body.riders[0].id)).toBe(1);
    expect(await realm('restaurants', r.body.restaurants[0].id)).toBe(1);
    expect(await realm('customers', r.body.customers[0].id)).toBe(1);
  });

  it('the full evaluator workflow still works: actors -> order -> signed webhook -> accept -> READY -> offer -> accept', async () => {
    await parkAllRiders();
    const a = await actors({ riders: 1, restaurants: 1, customers: 1, rider_capacity: 2 });
    const rider = a.riders[0]!;
    await place(rider.id, rider.token, NEAR.lat + 0.001, NEAR.lng + 0.001);
    const order = await placeOrder(a.customers[0]!.token, a.restaurants[0]!.id);
    expect(order.status).toBe('PLACED');
    // not acceptable before payment
    expect((await setStatus(a.restaurants[0]!.token, order.id, 'ACCEPTED')).status).toBe(409);
    expect((await pay(order.id, order.total)).status).toBe(200);
    expect((await setStatus(a.restaurants[0]!.token, order.id, 'ACCEPTED')).status).toBe(200);
    expect((await setStatus(a.restaurants[0]!.token, order.id, 'READY')).status).toBe(200);
    const offer = await waitForOffer(rider, order.id);
    const acc = await call('POST', `/api/riders/${rider.id}/offers/${offer.offer_id}/accept`, { token: rider.token });
    expect(acc.status).toBe(200);
    const view = await call('GET', `/api/orders/${order.id}`, { token: a.customers[0]!.token });
    expect(view.body).toMatchObject({ id: order.id, status: 'READY', total: order.total, rider_id: rider.id });
    // the assigned evaluator rider can read its evaluator order
    expect((await call('GET', `/api/orders/${order.id}`, { token: rider.token })).status).toBe(200);
  });
});

describe('realm isolation: evaluator actors never meet real actors', () => {
  it('an evaluator customer cannot order from a real restaurant, and a real customer cannot order from an evaluator restaurant', async () => {
    const a = await actors({ restaurants: 1, customers: 1 });
    const realRest = await realRestaurant();
    const realCust = await register('customer');
    const body = (restaurant_id: string) => ({
      restaurant_id,
      items: [{ name: 'Dal', unit_price: 200, quantity: 1 }],
      delivery: { lat: NEAR.lat + 0.01, lng: NEAR.lng + 0.01, address: 'Flat 4, Secret Lane' },
    });
    const evalToReal = await call('POST', '/api/orders', {
      token: a.customers[0]!.token,
      headers: { 'Idempotency-Key': crypto.randomUUID() },
      body: body(realRest.id),
    });
    expect(evalToReal.status).toBe(404);
    expect(evalToReal.body.error.code).toBe('RESTAURANT_NOT_FOUND');
    const realToEval = await call('POST', '/api/orders', {
      token: realCust.token,
      headers: { 'Idempotency-Key': crypto.randomUUID() },
      body: body(a.restaurants[0]!.id),
    });
    expect(realToEval.status).toBe(404);
    expect(realToEval.body.error.code).toBe('RESTAURANT_NOT_FOUND');
    // same realm still works both ways
    expect(
      (
        await call('POST', '/api/orders', {
          token: realCust.token,
          headers: { 'Idempotency-Key': crypto.randomUUID() },
          body: body(realRest.id),
        })
      ).status,
    ).toBe(201);
  });

  it('GET /api/restaurants shows each actor only its own realm; admins see both', async () => {
    const a = await actors({ restaurants: 1, customers: 1 });
    const realRest = await realRestaurant();
    const realCust = await register('customer');
    const ids = async (token: string) =>
      ((await call('GET', '/api/restaurants', { token })).body.restaurants as { id: string }[]).map((r) => r.id);
    const evalSees = await ids(a.customers[0]!.token);
    expect(evalSees).toContain(a.restaurants[0]!.id);
    expect(evalSees).not.toContain(realRest.id);
    const realSees = await ids(realCust.token);
    expect(realSees).toContain(realRest.id);
    expect(realSees).not.toContain(a.restaurants[0]!.id);
    const adminSees = await ids(await admin());
    expect(adminSees).toEqual(expect.arrayContaining([realRest.id, a.restaurants[0]!.id]));
  });

  it('an evaluator rider is never offered a real order and cannot read its delivery address; a real rider gets it', async () => {
    await parkAllRiders();
    const a = await actors({ riders: 3, rider_capacity: 2 });
    // evaluator riders sit exactly at the restaurant, the closest possible position ...
    for (const r of a.riders) await place(r.id, r.token, NEAR.lat, NEAR.lng);
    // ... while the only real rider is further away
    const realRider = await register('rider', { capacity: 2 });
    await place(realRider.id, realRider.token, NEAR.lat + 0.004, NEAR.lng + 0.004);
    const realRest = await realRestaurant();
    const realCust = await register('customer');
    const order = await placeOrder(realCust.token, realRest.id, {
      delivery: { lat: NEAR.lat + 0.01, lng: NEAR.lng + 0.01, address: 'Flat 4, Secret Lane' },
    });
    expect((await pay(order.id, order.total)).status).toBe(200);
    expect((await setStatus(realRest.token, order.id, 'ACCEPTED')).status).toBe(200);
    expect((await setStatus(realRest.token, order.id, 'READY')).status).toBe(200);
    // the real rider gets the offer even though evaluator riders are closer
    const offer = await waitForOffer(realRider, order.id);
    expect(offer).toBeTruthy();
    for (const r of a.riders) expect((await offersOf(r)).map((o) => o.order_id)).not.toContain(order.id);
    const offered = await db()
      .prepare(
        'SELECT COUNT(*) AS n FROM delivery_offers d JOIN riders r ON r.id = d.rider_id WHERE d.order_id = ? AND r.is_eval = 1',
      )
      .bind(order.id)
      .first<{ n: number }>();
    expect(offered!.n).toBe(0);
    // an evaluator rider cannot read the real order (no address leak)
    const peek = await call('GET', `/api/orders/${order.id}`, { token: a.riders[0]!.token });
    expect(peek.status).toBe(403);
    expect(JSON.stringify(peek.body)).not.toContain('Secret Lane');
  });

  it('with only evaluator riders nearby, a real order gets NO_RIDER instead of an evaluator rider', async () => {
    await parkAllRiders();
    const a = await actors({ riders: 2, rider_capacity: 2 });
    for (const r of a.riders) await place(r.id, r.token, NEAR.lat, NEAR.lng);
    const realRest = await realRestaurant();
    const realCust = await register('customer');
    const order = await placeOrder(realCust.token, realRest.id);
    expect((await pay(order.id, order.total)).status).toBe(200);
    expect((await setStatus(realRest.token, order.id, 'ACCEPTED')).status).toBe(200);
    expect((await setStatus(realRest.token, order.id, 'READY')).status).toBe(200);
    await waitFor(async () => (await orderRow(order.id))!.dispatch_status === 'NO_RIDER');
    for (const r of a.riders) expect((await offersOf(r)).map((o) => o.order_id)).not.toContain(order.id);
    expect((await orderRow(order.id))!.assigned_rider_id).toBeNull();
  });

  it('a real rider is never offered an evaluator order', async () => {
    await parkAllRiders();
    const realRider = await register('rider', { capacity: 2 });
    await place(realRider.id, realRider.token, NEAR.lat, NEAR.lng);
    const a = await actors({ riders: 0, restaurants: 1, customers: 1 });
    const order = await readyOrder(a);
    await waitFor(async () => (await orderRow(order.id))!.dispatch_status === 'NO_RIDER');
    expect((await offersOf(realRider)).map((o) => o.order_id)).not.toContain(order.id);
    expect((await call('GET', `/api/orders/${order.id}`, { token: realRider.token })).status).toBe(403);
  });

  it('migration backfill: actors with evaluator emails are evaluator actors, signed-up actors are real', async () => {
    const real = await register('customer');
    expect(await realm('customers', real.id)).toBe(0);
    const flagged = await db()
      .prepare(
        `SELECT COUNT(*) AS n FROM customers c JOIN users u ON u.id = c.user_id
          WHERE u.email LIKE 'eval-%@eval.tomato.local' AND c.is_eval <> 1`,
      )
      .first<{ n: number }>();
    expect(flagged!.n).toBe(0);
  });
});

describe('simulated (demo) payment', () => {
  it("works for an evaluator customer's own evaluator order", async () => {
    const a = await actors({ restaurants: 1, customers: 2 });
    const o = await placeOrder(a.customers[0]!.token, a.restaurants[0]!.id);
    expect((await call('POST', `/api/eval/payments/${o.id}/succeed`, { token: a.customers[1]!.token })).status).toBe(
      403,
    );
    const r = await call('POST', `/api/eval/payments/${o.id}/succeed`, { token: a.customers[0]!.token });
    expect(r.status).toBe(200);
    expect(r.body.payment_status).toBe('SUCCEEDED');
  });

  it('is refused for a real storefront customer, even on their own order, and the order stays unpaid', async () => {
    const realRest = await realRestaurant();
    const realCust = await register('customer');
    const o = await placeOrder(realCust.token, realRest.id);
    const r = await call('POST', `/api/eval/payments/${o.id}/succeed`, { token: realCust.token });
    expect(r.status).toBe(403);
    expect(r.body.error.code).toBe('DEMO_PAYMENT_NOT_ALLOWED');
    expect((await orderRow(o.id))!.payment_status).toBe('PENDING');
    expect((await setStatus(realRest.token, o.id, 'ACCEPTED')).body.error.code).toBe('PAYMENT_REQUIRED');
    const events = await db()
      .prepare('SELECT COUNT(*) AS n FROM payment_events WHERE order_id = ?')
      .bind(o.id)
      .first<{ n: number }>();
    expect(events!.n).toBe(0);
  });

  it('works for admins, and is refused to riders, restaurants and anonymous callers', async () => {
    const realRest = await realRestaurant();
    const realCust = await register('customer');
    const o = await placeOrder(realCust.token, realRest.id);
    const a = await actors({ riders: 1, restaurants: 1 });
    expect((await call('POST', `/api/eval/payments/${o.id}/succeed`)).status).toBe(401);
    expect((await call('POST', `/api/eval/payments/${o.id}/succeed`, { token: a.riders[0]!.token })).status).toBe(403);
    expect((await call('POST', `/api/eval/payments/${o.id}/succeed`, { token: realRest.token })).status).toBe(403);
    const r = await call('POST', `/api/eval/payments/${o.id}/succeed`, { token: await admin() });
    expect(r.status).toBe(200);
    expect(r.body.payment_status).toBe('SUCCEEDED');
  });
});

describe('evaluator actor creation limits', () => {
  it('rate limits /api/eval/actors per IP (60 per minute) without affecting other IPs', async () => {
    await awayFromWindowEdge();
    const ip = freshIp();
    const mint = (from: string) =>
      call('POST', '/api/eval/actors', { headers: { 'cf-connecting-ip': from }, body: { customers: 1, near: NEAR } });
    const statuses: number[] = [];
    for (let i = 0; i < 61; i++) statuses.push((await mint(ip)).status);
    expect(statuses.slice(0, 60).every((s) => s === 201)).toBe(true);
    const last = await mint(ip);
    expect(last.status).toBe(429);
    expect(last.body.error.code).toBe('RATE_LIMITED');
    expect(last.headers.get('Retry-After')).toBe('60');
    expect((await mint(freshIp())).status).toBe(201);
  }, 60_000);

  it('is exact under a concurrent burst: 100 parallel requests from one IP -> exactly 60 created, 40 refused', async () => {
    await awayFromWindowEdge();
    const ip = freshIp();
    const results = await Promise.all(
      Array.from({ length: 100 }, () =>
        call('POST', '/api/eval/actors', { headers: { 'cf-connecting-ip': ip }, body: { customers: 1, near: NEAR } }),
      ),
    );
    const ok = results.filter((r) => r.status === 201);
    const refused = results.filter((r) => r.status === 429);
    expect(ok).toHaveLength(60);
    expect(refused).toHaveLength(40);
    for (const r of refused) {
      expect(r.body.error).toMatchObject({ code: 'RATE_LIMITED', details: { policy: 'eval_actors', limit: 60 } });
      expect(r.headers.get('Retry-After')).toBe('60');
    }
    // success responses keep the evaluator contract
    expect(ok[0]!.body.customers[0]).toEqual(
      expect.objectContaining({ id: expect.any(String), token: expect.any(String) }),
    );
    // refused requests created nothing: exactly 60 customers exist for this burst
    expect(new Set(ok.map((r) => r.body.customers[0].id)).size).toBe(60);
    // a different IP is unaffected
    expect(
      (
        await call('POST', '/api/eval/actors', {
          headers: { 'cf-connecting-ip': freshIp() },
          body: { customers: 1, near: NEAR },
        })
      ).status,
    ).toBe(201);
  }, 60_000);

  it('sustained traffic: a full previous window does not carry over; the next window starts fresh', async () => {
    await awayFromWindowEdge();
    const ip = freshIp();
    const now = Date.now();
    const current = now - (now % STRICT_WINDOW_MS);
    // the previous minute was used up completely by this IP
    await db()
      .prepare('INSERT INTO rate_limit_windows (key, window_start, count) VALUES (?, ?, 500)')
      .bind(`eval_actors:ip:${ip}`, current - STRICT_WINDOW_MS)
      .run();
    const r = await call('POST', '/api/eval/actors', {
      headers: { 'cf-connecting-ip': ip },
      body: { customers: 1, near: NEAR },
    });
    expect(r.status).toBe(201);
    const row = await db()
      .prepare('SELECT count FROM rate_limit_windows WHERE key = ? AND window_start = ?')
      .bind(`eval_actors:ip:${ip}`, current)
      .first<{ count: number }>();
    expect(row?.count).toBe(1);
  });

  it('falls back to the binding limiter if the counter table is missing (deploy before migration 0008)', async () => {
    await db().prepare('ALTER TABLE rate_limit_windows RENAME TO rate_limit_windows_off').run();
    try {
      const r = await call('POST', '/api/eval/actors', {
        headers: { 'cf-connecting-ip': freshIp() },
        body: { customers: 1, near: NEAR },
      });
      expect(r.status).toBe(201);
    } finally {
      await db().prepare('ALTER TABLE rate_limit_windows_off RENAME TO rate_limit_windows').run();
    }
  });

  it('enforces the daily actor cap atomically and creates nothing when refused', async () => {
    const conf = loadConfig(env);
    const limit = conf.evalDailyActorLimit;
    const day = new Date().toISOString().slice(0, 10);
    const before = await db()
      .prepare('SELECT actors FROM eval_usage WHERE day = ?')
      .bind(day)
      .first<{ actors: number }>();
    try {
      await db()
        .prepare(
          'INSERT INTO eval_usage (day, actors) VALUES (?, ?) ON CONFLICT (day) DO UPDATE SET actors = excluded.actors',
        )
        .bind(day, limit - 3)
        .run();
      const users = async () => (await db().prepare('SELECT COUNT(*) AS n FROM users').first<{ n: number }>())!.n;
      const n0 = await users();
      const over = await call('POST', '/api/eval/actors', {
        headers: { 'cf-connecting-ip': freshIp() },
        body: { customers: 4, near: NEAR },
      });
      expect(over.status).toBe(429);
      expect(over.body.error.code).toBe('EVAL_DAILY_LIMIT');
      expect(await users()).toBe(n0);
      // two concurrent requests for the last 3 actors: exactly one wins
      const both = await Promise.all(
        [0, 1].map(() =>
          call('POST', '/api/eval/actors', {
            headers: { 'cf-connecting-ip': freshIp() },
            body: { customers: 3, near: NEAR },
          }),
        ),
      );
      expect(both.map((r) => r.status).sort()).toEqual([201, 429]);
      expect(await users()).toBe(n0 + 3);
      // and the service refuses directly when nothing is left
      await expect(reserveDailyActors(env.DB, conf, 1)).rejects.toMatchObject({ code: 'EVAL_DAILY_LIMIT' });
    } finally {
      await db()
        .prepare(
          'INSERT INTO eval_usage (day, actors) VALUES (?, ?) ON CONFLICT (day) DO UPDATE SET actors = excluded.actors',
        )
        .bind(day, before?.actors ?? 0)
        .run();
    }
  });

  it('rejects a single request larger than the daily cap', async () => {
    const conf = { ...loadConfig(env), evalDailyActorLimit: 5 };
    await expect(reserveDailyActors(env.DB, conf, 6)).rejects.toMatchObject({ code: 'EVAL_DAILY_LIMIT' });
  });
});

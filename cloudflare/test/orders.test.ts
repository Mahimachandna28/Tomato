import { describe, expect, it } from 'vitest';
import { actors, call, db, pay, placeOrder, setStatus } from './helpers';

describe('orders: create, idempotency, lifecycle', () => {
  it('creates an order with server-side pricing and an order.placed event', async () => {
    const a = await actors({ riders: 0, restaurants: 1, customers: 1 });
    const o = await placeOrder(a.customers[0]!.token, a.restaurants[0]!.id);
    expect(o.status).toBe('PLACED');
    expect(o.total).toBe(420);
    const got = await call('GET', `/api/orders/${o.id}`, { token: a.customers[0]!.token });
    expect(got.status).toBe(200);
    expect(got.body).toMatchObject({ id: o.id, status: 'PLACED', payment_status: 'PENDING', total: 420 });
    expect(got.body.items).toHaveLength(1);
    const ev = await db()
      .prepare('SELECT type FROM order_events WHERE order_id = ?')
      .bind(o.id)
      .all<{ type: string }>();
    expect(ev.results.map((e) => e.type)).toContain('order.placed');
  });

  it('accepts a request without an Idempotency-Key and replays the same response for the same key', async () => {
    const a = await actors({ riders: 0, restaurants: 1, customers: 1 });
    const token = a.customers[0]!.token;
    const body = { restaurant_id: a.restaurants[0]!.id, items: [{ name: 'Dosa', unit_price: 120, quantity: 1 }] };
    const keyless = await call('POST', '/api/orders', { token, body });
    expect(keyless.status).toBe(201);
    expect(keyless.headers.get('Idempotent-Replayed')).toBeNull();

    const key = `idem-${crypto.randomUUID()}`;
    const first = await call('POST', '/api/orders', { token, body, headers: { 'Idempotency-Key': key } });
    const second = await call('POST', '/api/orders', { token, body, headers: { 'Idempotency-Key': key } });
    expect(first.status).toBe(201);
    expect(second.status).toBe(201);
    expect(second.headers.get('Idempotent-Replayed')).toBe('true');
    expect(second.body.id).toBe(first.body.id);

    const conflict = await call('POST', '/api/orders', {
      token,
      body: { ...body, notes: 'different' },
      headers: { 'Idempotency-Key': key },
    });
    expect(conflict.status).toBe(422);
    expect(conflict.body.error.code).toBe('IDEMPOTENCY_KEY_REUSED');
  });

  it('concurrent requests with one key create exactly one order', async () => {
    const a = await actors({ riders: 0, restaurants: 1, customers: 1 });
    const token = a.customers[0]!.token;
    const key = `race-${crypto.randomUUID()}`;
    const body = { restaurant_id: a.restaurants[0]!.id, items: [{ name: 'Idli', unit_price: 80, quantity: 3 }] };
    const results = await Promise.all(
      Array.from({ length: 8 }, () =>
        call('POST', '/api/orders', { token, body, headers: { 'Idempotency-Key': key } }),
      ),
    );
    expect(new Set(results.map((r) => r.body.id)).size).toBe(1);
    expect(results.every((r) => r.status === 201)).toBe(true);
    const n = await db()
      .prepare('SELECT count(*) AS n FROM idempotency_records WHERE key = ?')
      .bind(key)
      .first<{ n: number }>();
    expect(n!.n).toBe(1);
  });

  it('enforces the state machine, roles and payment-before-accept', async () => {
    const a = await actors({ riders: 0, restaurants: 2, customers: 2 });
    const [r0, r1] = a.restaurants;
    const [c0, c1] = a.customers;
    const o = await placeOrder(c0!.token, r0!.id);

    // other customers / restaurants cannot see or change it
    expect((await call('GET', `/api/orders/${o.id}`, { token: c1!.token })).status).toBe(403);
    expect((await setStatus(r1!.token, o.id, 'ACCEPTED')).status).toBe(403);

    // unpaid: restaurant cannot accept
    const unpaid = await setStatus(r0!.token, o.id, 'ACCEPTED');
    expect(unpaid.status).toBe(409);
    expect(unpaid.body.error.code).toBe('PAYMENT_REQUIRED');
    // invalid jump
    const jump = await setStatus(r0!.token, o.id, 'PICKED_UP');
    expect(jump.status).toBe(409);
    expect(jump.body.error.code).toBe('INVALID_STATUS_TRANSITION');
    // PLACED -> READY is not a legal edge for anyone
    expect((await setStatus(c0!.token, o.id, 'READY')).status).toBe(409);

    expect((await pay(o.id, o.total)).status).toBe(200);
    const acc = await setStatus(r0!.token, o.id, 'ACCEPTED');
    expect(acc.status).toBe(200);
    expect(acc.body.status).toBe('ACCEPTED');
    // same status again is a no-op, not an error
    expect((await setStatus(r0!.token, o.id, 'ACCEPTED')).status).toBe(200);
    // customer can no longer cancel after acceptance
    const late = await setStatus(c0!.token, o.id, 'CANCELLED');
    expect(late.status).toBe(409);
    expect(late.body.error.code).toBe('CANCELLATION_NOT_ALLOWED');
    // customers cannot mark READY
    const cr = await setStatus(c0!.token, o.id, 'READY');
    expect(cr.status).toBe(403);
    expect(cr.body.error.code).toBe('FORBIDDEN_ROLE');
    expect((await setStatus(r0!.token, o.id, 'READY')).status).toBe(200);
    // hand-over (PICKED_UP) needs an assigned rider
    const nr = await setStatus(r0!.token, o.id, 'PICKED_UP');
    expect(nr.status).toBe(409);
    expect(nr.body.error.code).toBe('RIDER_NOT_ASSIGNED');
  });

  it('customer can cancel a PLACED order; terminal orders reject further changes', async () => {
    const a = await actors({ riders: 0, restaurants: 1, customers: 1 });
    const o = await placeOrder(a.customers[0]!.token, a.restaurants[0]!.id);
    const c = await setStatus(a.customers[0]!.token, o.id, 'CANCELLED', 'changed my mind');
    expect(c.status).toBe(200);
    expect(c.body.status).toBe('CANCELLED');
    const again = await setStatus(a.restaurants[0]!.token, o.id, 'ACCEPTED');
    expect(again.status).toBe(409);
  });

  it("lists only the caller's orders", async () => {
    const a = await actors({ riders: 0, restaurants: 1, customers: 2 });
    await placeOrder(a.customers[0]!.token, a.restaurants[0]!.id);
    const mine = await call('GET', '/api/orders', { token: a.customers[1]!.token });
    expect(mine.status).toBe(200);
    expect(mine.body.orders).toHaveLength(0);
    const rest = await call('GET', '/api/orders', { token: a.restaurants[0]!.token });
    expect(rest.body.orders).toHaveLength(1);
  });
});

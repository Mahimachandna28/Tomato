import { env } from 'cloudflare:workers';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { DEMO_PASSWORD, seedCatalog } from '../src/catalog/seed';
import { loadConfig } from '../src/env';
import { checkoutSignature, webhookSignature } from '../src/payments/razorpay';
import { actors, call, NEAR, pay, placeOrder, setStatus } from './helpers';

/**
 * Payment-first storefront lifecycle: a checkout is a pending-payment record;
 * the order exists (PLACED) only after a server-verified Razorpay payment,
 * exactly once, whatever the order or number of confirmations.
 */
const KEY_SECRET = 'unit-test-razorpay-key-secret';
const WEBHOOK_SECRET = 'unit-test-razorpay-webhook-secret';
const ADDRESS = {
  label: 'Home',
  address: 'B-12, Connaught Place, New Delhi',
  lat: NEAR.lat + 0.004,
  lng: NEAR.lng + 0.004,
};
const CONTACT = { name: 'Payment Tester', phone: '9876543210' };

interface Catalog {
  restaurants: { id: string; slug: string }[];
  items: { id: string; slug: string; restaurant_id: string }[];
}
let cat: Catalog;
const customers: { token: string; id: string }[] = [];
let keyN = 0;

type Payment = { order_id: string; amount: number; currency: string; status: string };
let payments: Map<string, Payment>;
let lookupMode: 'ok' | 'down' = 'ok';
let rzpOrders = 0;

function stubRazorpay() {
  const real = globalThis.fetch;
  payments = new Map();
  lookupMode = 'ok';
  vi.spyOn(globalThis, 'fetch').mockImplementation(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input instanceof Request ? input.url : input);
    if (!url.startsWith('https://api.razorpay.com/')) return real(input, init);
    const m = url.match(/\/v1\/payments\/([^/]+)(\/capture)?$/);
    if (m) {
      if (lookupMode === 'down') return new Response('unavailable', { status: 503 });
      const p = payments.get(decodeURIComponent(m[1]!));
      if (!p) return Response.json({ error: { code: 'BAD_REQUEST_ERROR' } }, { status: 400 });
      if (m[2]) p.status = 'captured';
      return Response.json({ id: m[1], ...p });
    }
    const body = JSON.parse(String(init?.body));
    rzpOrders++;
    return Response.json({
      id: `order_L${crypto.randomUUID().replace(/-/g, '').slice(0, 12)}`,
      amount: body.amount,
      currency: 'INR',
    });
  });
}
afterEach(() => vi.restoreAllMocks());

beforeAll(async () => {
  await seedCatalog(env.DB, loadConfig(env));
  for (let i = 0; i < 2; i++) {
    const reg = await call('POST', '/api/auth/register', {
      headers: { 'cf-connecting-ip': `203.0.113.${120 + i}` },
      body: {
        role: 'customer',
        email: `payfirst${i}-${crypto.randomUUID()}@example.com`,
        password: 'Sup3rSecret!',
        name: `Payer ${i}`,
      },
    });
    expect(reg.status).toBe(201);
    customers.push({ token: reg.body.token, id: reg.body.user.actor_id });
  }
  cat = (await call<Catalog>('GET', `/api/catalog?lat=${ADDRESS.lat}&lng=${ADDRESS.lng}`)).body;
});

const rest = (slug: string) => cat.restaurants.find((r) => r.slug === slug)!;
const item = (r: string, slug: string) => cat.items.find((i) => i.restaurant_id === rest(r).id && i.slug === slug)!;

async function checkout(customer = 0) {
  const r = await call('POST', '/api/checkout/orders', {
    token: customers[customer]!.token,
    headers: { 'Idempotency-Key': `pf-${Date.now()}-${keyN++}` },
    body: {
      restaurant_id: rest('udupi-leaf').id,
      items: [{ menu_item_id: item('udupi-leaf', 'masala-dosa').id, quantity: 2 }],
      address: ADDRESS,
      contact: CONTACT,
    },
  });
  expect(r.status, JSON.stringify(r.body)).toBe(201);
  return r.body.order as { id: string; total: number; status: string };
}

async function startPayment(orderId: string, customer = 0) {
  const r = await call('POST', '/api/payments/razorpay/order', {
    token: customers[customer]!.token,
    body: { order_id: orderId },
  });
  expect(r.status, JSON.stringify(r.body)).toBe(200);
  return r.body.razorpay_order_id as string;
}

async function verify(orderId: string, rzp: string, paymentId: string, customer = 0) {
  return call('POST', '/api/payments/razorpay/verify', {
    token: customers[customer]!.token,
    body: {
      order_id: orderId,
      razorpay_order_id: rzp,
      razorpay_payment_id: paymentId,
      razorpay_signature: await checkoutSignature(KEY_SECRET, rzp, paymentId),
    },
  });
}

async function hook(event: string, entity: Record<string, unknown>, secret = WEBHOOK_SECRET) {
  const raw = JSON.stringify({ event, payload: { payment: { entity } } });
  return call('POST', '/api/payments/razorpay/webhook', {
    raw,
    headers: { 'Content-Type': 'application/json', 'X-Razorpay-Signature': await webhookSignature(secret, raw) },
  });
}

const count = async (sql: string, ...args: unknown[]) =>
  (await env.DB.prepare(sql)
    .bind(...args)
    .first<{ n: number }>())!.n;
const session = (id: string) =>
  env.DB.prepare(
    'SELECT status, payment_status, refund_required, provider_payment_id FROM checkout_sessions WHERE id = ?',
  )
    .bind(id)
    .first<{ status: string; payment_status: string; refund_required: number; provider_payment_id: string | null }>();

async function restaurantToken() {
  const r = await call('POST', '/api/auth/login', {
    body: { email: 'restaurant12@tomato.local', password: DEMO_PASSWORD },
  });
  return r.body.token as string;
}

describe('payment-first checkout lifecycle', () => {
  it('before payment: AWAITING_PAYMENT, no order, nothing for restaurants, riders or dispatch', async () => {
    stubRazorpay();
    const o = await checkout();
    expect(o.status).toBe('AWAITING_PAYMENT');
    const owner = await restaurantToken();
    // The restaurant cannot accept, and nobody can move it through the order workflow: it is not an order.
    for (const status of ['ACCEPTED', 'READY', 'PICKED_UP', 'DELIVERED']) {
      expect((await setStatus(owner, o.id, status)).status).toBe(404);
    }
    expect(await count('SELECT COUNT(*) AS n FROM orders WHERE id = ?', o.id)).toBe(0);
    expect(await count('SELECT COUNT(*) AS n FROM delivery_offers WHERE order_id = ?', o.id)).toBe(0);
    expect(await count('SELECT COUNT(*) AS n FROM order_events WHERE order_id = ?', o.id)).toBe(0);
    const list = await call('GET', '/api/orders?limit=100', { token: owner });
    expect(list.body.orders.map((x: { id: string }) => x.id)).not.toContain(o.id);
  });

  it('the database refuses an unpaid order beyond PLACED (accepted, picked up or delivered)', async () => {
    const r = rest('udupi-leaf');
    for (const status of ['ACCEPTED', 'READY', 'DELIVERED']) {
      await expect(
        env.DB.prepare(
          `INSERT INTO orders (id, customer_id, restaurant_id, status, total, payment_status, delivery_lat, delivery_lng, assigned_rider_id, created_at, updated_at)
           VALUES (?, ?, ?, ?, 100, 'PENDING', 28.6, 77.2, NULL, 0, 0)`,
        )
          .bind(crypto.randomUUID(), customers[0]!.id, r.id, status)
          .run(),
      ).rejects.toThrow(/CHECK constraint failed/);
    }
  });

  it('successful payment: verified server-side, then PLACED exactly once and the normal workflow starts', async () => {
    stubRazorpay();
    const o = await checkout();
    const rzp = await startPayment(o.id);
    payments.set('pay_OK1', { order_id: rzp, amount: o.total * 100, currency: 'INR', status: 'captured' });
    // Checkout handler and webhook racing, several times each.
    const results = await Promise.all([
      verify(o.id, rzp, 'pay_OK1'),
      verify(o.id, rzp, 'pay_OK1'),
      hook('payment.captured', { id: 'pay_OK1', order_id: rzp, amount: o.total * 100 }),
      hook('order.paid', { id: 'pay_OK1', order_id: rzp, amount: o.total * 100 }),
      hook('payment.captured', { id: 'pay_OK1', order_id: rzp, amount: o.total * 100 }),
    ]);
    for (const r of results) expect(r.status, JSON.stringify(r.body)).toBe(200);
    expect(results.filter((r) => r.body.outcome === 'processed')).toHaveLength(1);
    expect(results.filter((r) => r.body.outcome === 'duplicate')).toHaveLength(4);
    expect(await count('SELECT COUNT(*) AS n FROM orders WHERE id = ?', o.id)).toBe(1);
    expect(await count('SELECT COUNT(*) AS n FROM payments WHERE order_id = ?', o.id)).toBe(1);
    expect(
      await count("SELECT COUNT(*) AS n FROM order_events WHERE order_id = ? AND type = 'order.placed'", o.id),
    ).toBe(1);
    expect(
      await count("SELECT COUNT(*) AS n FROM payment_events WHERE order_id = ? AND status = 'PROCESSED'", o.id),
    ).toBe(1);
    const order = (await call('GET', `/api/orders/${o.id}`, { token: customers[0]!.token })).body;
    expect(order).toMatchObject({
      status: 'PLACED',
      payment_status: 'SUCCEEDED',
      dispatch_status: 'NOT_STARTED',
      total: o.total,
    });
    expect(order.timestamps.paid_at).not.toBeNull();
    const details = await call('GET', `/api/orders/${o.id}/details`, { token: customers[0]!.token });
    expect(details.body.pricing.total).toBe(o.total);
    // The history starts with the payment and the placement: nothing happened to it before it was paid.
    const history = (
      await env.DB.prepare('SELECT type, to_status FROM order_events WHERE order_id = ? ORDER BY id').bind(o.id).all<{
        type: string;
        to_status: string | null;
      }>()
    ).results;
    expect(history).toEqual([
      { type: 'payment.succeeded', to_status: null },
      { type: 'order.placed', to_status: 'PLACED' },
    ]);
    // Now the restaurant sees it and the normal workflow proceeds.
    const owner = await restaurantToken();
    const list = await call('GET', '/api/orders?limit=100', { token: owner });
    expect(list.body.orders.map((x: { id: string }) => x.id)).toContain(o.id);
    expect((await setStatus(owner, o.id, 'ACCEPTED')).status).toBe(200);
    expect((await setStatus(owner, o.id, 'READY')).status).toBe(200);
    // The checkout points at the order; paying again is refused.
    const s = await call('GET', `/api/checkout/sessions/${o.id}`, { token: customers[0]!.token });
    expect(s.body.checkout).toMatchObject({ status: 'PLACED', payment_status: 'SUCCEEDED', order_id: o.id });
    expect(
      (await call('POST', '/api/payments/razorpay/order', { token: customers[0]!.token, body: { order_id: o.id } }))
        .body.error.code,
    ).toBe('ALREADY_PAID');
    expect(
      (await call('POST', `/api/checkout/sessions/${o.id}/cancel`, { token: customers[0]!.token, body: {} })).status,
    ).toBe(409);
  });

  it('cancelled Checkout and failed payment keep it awaiting; retry then pays', async () => {
    stubRazorpay();
    const o = await checkout();
    const first = await startPayment(o.id);
    const cancelled = await call('POST', '/api/payments/razorpay/failure', {
      token: customers[0]!.token,
      body: { order_id: o.id, razorpay_order_id: first, reason: 'cancelled' },
    });
    expect(cancelled.body).toMatchObject({
      recorded: true,
      payment_status: 'PENDING',
      order_status: 'AWAITING_PAYMENT',
      retry_allowed: true,
    });
    const second = await startPayment(o.id);
    expect(second).not.toBe(first);
    const failed = await hook('payment.failed', {
      id: 'pay_F1',
      order_id: second,
      amount: o.total * 100,
      error_description: 'Card declined',
    });
    expect(failed.status).toBe(200);
    expect(await session(o.id)).toMatchObject({ status: 'AWAITING_PAYMENT', payment_status: 'FAILED' });
    expect(await count('SELECT COUNT(*) AS n FROM orders WHERE id = ?', o.id)).toBe(0);
    // A payment Razorpay reports as failed is never applied, even with a valid signature.
    const third = await startPayment(o.id);
    payments.set('pay_F2', { order_id: third, amount: o.total * 100, currency: 'INR', status: 'failed' });
    const v = await verify(o.id, third, 'pay_F2');
    expect(v.status).toBe(422);
    expect(v.body.error.code).toBe('PAYMENT_NOT_CONFIRMED');
    // Retry succeeds (an authorized payment is captured by the server).
    const fourth = await startPayment(o.id);
    payments.set('pay_OK2', { order_id: fourth, amount: o.total * 100, currency: 'INR', status: 'authorized' });
    const ok = await verify(o.id, fourth, 'pay_OK2');
    expect(ok.status, JSON.stringify(ok.body)).toBe(200);
    expect(ok.body).toMatchObject({ order_status: 'PLACED', payment_status: 'SUCCEEDED', outcome: 'processed' });
    expect(payments.get('pay_OK2')!.status).toBe('captured');
  });

  it('delayed webhook: if Razorpay cannot be reached the order waits, and the signed webhook places it later', async () => {
    stubRazorpay();
    const o = await checkout();
    const rzp = await startPayment(o.id);
    payments.set('pay_D1', { order_id: rzp, amount: o.total * 100, currency: 'INR', status: 'captured' });
    lookupMode = 'down';
    const v = await verify(o.id, rzp, 'pay_D1');
    expect(v.status).toBe(200);
    expect(v.body).toMatchObject({
      verified: false,
      confirmation: 'pending',
      order_status: 'AWAITING_PAYMENT',
      payment_status: 'PENDING',
    });
    expect(await count('SELECT COUNT(*) AS n FROM orders WHERE id = ?', o.id)).toBe(0);
    // Browser refresh: the same open Razorpay order is reused.
    expect(await startPayment(o.id)).toBe(rzp);
    const late = await hook('payment.captured', { id: 'pay_D1', order_id: rzp, amount: o.total * 100 });
    expect(late.body.outcome).toBe('processed');
    expect((await call('GET', `/api/orders/${o.id}`, { token: customers[0]!.token })).body.status).toBe('PLACED');
  });

  it('incorrect amount, wrong Razorpay order and forged webhook signatures never place an order', async () => {
    stubRazorpay();
    const o = await checkout();
    const rzp = await startPayment(o.id);
    payments.set('pay_SHORT', { order_id: rzp, amount: o.total * 100 - 100, currency: 'INR', status: 'captured' });
    const short = await verify(o.id, rzp, 'pay_SHORT');
    expect(short.status).toBe(422);
    expect(short.body.error.code).toBe('AMOUNT_MISMATCH');
    payments.set('pay_OTHER', {
      order_id: 'order_SomeoneElse',
      amount: o.total * 100,
      currency: 'INR',
      status: 'captured',
    });
    const other = await verify(o.id, rzp, 'pay_OTHER');
    expect(other.status).toBe(422);
    expect(other.body.error.code).toBe('PAYMENT_NOT_CONFIRMED');
    const shortHook = await hook('payment.captured', { id: 'pay_SHORT', order_id: rzp, amount: o.total * 100 - 100 });
    expect(shortHook.status).toBe(422);
    const forged = await hook(
      'payment.captured',
      { id: 'pay_FORGED', order_id: rzp, amount: o.total * 100 },
      'not-the-secret',
    );
    expect(forged.status).toBe(401);
    // The public challenge webhook secret cannot pay a storefront checkout.
    await pay(o.id, o.total);
    expect(await count('SELECT COUNT(*) AS n FROM orders WHERE id = ?', o.id)).toBe(0);
    expect(await session(o.id)).toMatchObject({ status: 'AWAITING_PAYMENT', payment_status: 'PENDING' });
  });

  it("another customer cannot pay, verify or cancel someone else's checkout", async () => {
    stubRazorpay();
    const mine = await checkout(0);
    const theirs = await checkout(1);
    const rzpTheirs = await startPayment(theirs.id, 1);
    payments.set('pay_X', { order_id: rzpTheirs, amount: theirs.total * 100, currency: 'INR', status: 'captured' });
    // Using my own order id with their Razorpay order.
    const cross = await verify(mine.id, rzpTheirs, 'pay_X', 0);
    expect(cross.status).toBe(404);
    expect((await verify(theirs.id, rzpTheirs, 'pay_X', 0)).status).toBe(403);
    expect((await call('GET', `/api/checkout/sessions/${theirs.id}`, { token: customers[0]!.token })).status).toBe(403);
    expect(await count('SELECT COUNT(*) AS n FROM orders WHERE id IN (?, ?)', mine.id, theirs.id)).toBe(0);
  });

  it('paid after cancelling, or paid twice: no second order, the extra money is flagged for refund', async () => {
    stubRazorpay();
    const o = await checkout();
    const rzp = await startPayment(o.id);
    const c = await call('POST', `/api/checkout/sessions/${o.id}/cancel`, {
      token: customers[0]!.token,
      body: { reason: 'Changed my mind' },
    });
    expect(c.body.checkout.status).toBe('CANCELLED');
    const late = await hook('payment.captured', { id: 'pay_LATE', order_id: rzp, amount: o.total * 100 });
    expect(late.status).toBe(200);
    expect(late.body).toMatchObject({ outcome: 'ignored', refund_required: true });
    expect(await count('SELECT COUNT(*) AS n FROM orders WHERE id = ?', o.id)).toBe(0);
    expect(await session(o.id)).toMatchObject({ status: 'CANCELLED', refund_required: 1 });

    const p = await checkout();
    const r1 = await startPayment(p.id);
    expect((await hook('payment.captured', { id: 'pay_A', order_id: r1, amount: p.total * 100 })).body.outcome).toBe(
      'processed',
    );
    const twice = await hook('payment.captured', { id: 'pay_B', order_id: r1, amount: p.total * 100 });
    expect(twice.body).toMatchObject({ refund_required: true });
    expect(await count('SELECT COUNT(*) AS n FROM orders WHERE id = ?', p.id)).toBe(1);
    expect(await session(p.id)).toMatchObject({ status: 'PLACED', provider_payment_id: 'pay_A', refund_required: 1 });
  });

  it('the challenge order API is unchanged: POST /api/orders still creates PLACED + PENDING, paid by the signed webhook', async () => {
    const ev = await actors({ customers: 1, restaurants: 1, riders: 0 });
    const o = await placeOrder(ev.customers[0]!.token, ev.restaurants[0]!.id);
    expect(o).toMatchObject({ status: 'PLACED', payment_status: 'PENDING' });
    expect((await pay(o.id, o.total)).status).toBe(200);
    const after = await call('GET', `/api/orders/${o.id}`, { token: ev.customers[0]!.token });
    expect(after.body).toMatchObject({ status: 'PLACED', payment_status: 'SUCCEEDED' });
  });
});

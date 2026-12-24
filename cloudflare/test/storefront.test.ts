import { env } from 'cloudflare:workers';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { signAccessToken } from '../src/auth/jwt';
import { DEMO_PASSWORD, seedCatalog } from '../src/catalog/seed';
import { loadConfig } from '../src/env';
import { checkoutSignature, razorpayConfig, webhookSignature } from '../src/payments/razorpay';
import { actors, call, NEAR, parkAllRiders, place, setStatus, waitFor, type Actors } from './helpers';

const KEY_SECRET = 'unit-test-razorpay-key-secret';
const WEBHOOK_SECRET = 'unit-test-razorpay-webhook-secret';
const ADDRESS = {
  label: 'Home',
  address: 'B-12, Connaught Place, New Delhi',
  lat: NEAR.lat + 0.004,
  lng: NEAR.lng + 0.004,
};
const LEGACY = [
  'spice-route',
  'tandoor-nights',
  'green-bowl',
  'pasta-piazza',
  'chai-and-chaat',
  'dragon-wok',
  'slice-republic',
  'burger-barn',
  'biryani-darbar',
  'momo-junction',
  'sugar-and-crumb',
  'udupi-leaf',
];
const CONTACT = { name: 'Asha Verma', phone: '98765 43210' };

interface Item {
  id: string;
  slug: string;
  restaurant_id: string;
  name: string;
  price: number;
  options: { id: string; choices: { id: string; price: number }[] }[];
}
interface Catalog {
  restaurants: {
    id: string;
    slug: string;
    delivery_fee: number;
    distance_km: number | null;
    delivery_minutes: { min: number };
    serviceable: boolean;
    city: string | null;
  }[];
  items: Item[];
  categories: unknown[];
  photos: Record<string, number>;
}

let a: Actors;
let cat: Catalog;
const rest = (slug: string) => cat.restaurants.find((r) => r.slug === slug)!;
const item = (restSlug: string, slug: string) =>
  cat.items.find((i) => i.restaurant_id === rest(restSlug).id && i.slug === slug)!;

let keyN = 0;
const key = () => `sf-${Date.now()}-${keyN++}`;

async function adminToken(): Promise<string> {
  const id = crypto.randomUUID();
  await env.DB.prepare(
    "INSERT INTO users (id, email, password_hash, role, name, created_at, updated_at) VALUES (?, ?, 'disabled$token-only', 'admin', 'Storefront Admin', 0, 0)",
  )
    .bind(id, `sf-admin-${id}@test.local`)
    .run();
  const conf = loadConfig(env);
  return (
    await signAccessToken(
      { userId: id, role: 'admin' },
      { secret: conf.jwtSecret!, issuer: conf.jwtIssuer, expiresInSeconds: 600 },
    )
  ).token;
}

async function login(email: string) {
  const r = await call('POST', '/api/auth/login', { body: { email, password: DEMO_PASSWORD } });
  expect(r.status, JSON.stringify(r.body)).toBe(200);
  return r.body as { token: string; user: { actor_id: string } };
}

function checkout(token: string, body: Record<string, unknown>, k = key()) {
  return call('POST', '/api/checkout/orders', { token, headers: { 'Idempotency-Key': k }, body });
}

const pizzaLine = (qty = 2) => ({
  menu_item_id: item('pasta-piazza', 'margherita').id,
  quantity: qty,
  options: { size: ['large'], crust: ['burst'], toppings: ['cheese', 'olives'] },
});

beforeAll(async () => {
  const seeded = await seedCatalog(env.DB, loadConfig(env));
  // 12 original central-Delhi restaurants + the India-wide set (see test/india-catalog.test.ts).
  expect(seeded.restaurants).toBeGreaterThanOrEqual(150);
  // Storefront shoppers are REAL customers (signed up normally), never evaluator actors:
  // evaluator customers cannot order from real restaurants.
  const customers: Actors['customers'] = [];
  for (let i = 0; i < 3; i++) {
    const reg = await call('POST', '/api/auth/register', {
      headers: { 'cf-connecting-ip': `203.0.113.${50 + i}` },
      body: {
        role: 'customer',
        email: `shopper${i}-${crypto.randomUUID()}@example.com`,
        password: 'Sup3rSecret!',
        name: `Shopper ${i}`,
      },
    });
    expect(reg.status, JSON.stringify(reg.body)).toBe(201);
    customers.push({ id: reg.body.user.actor_id, token: reg.body.token });
  }
  a = { riders: [], restaurants: [], customers };
  const r = await call<Catalog>('GET', `/api/catalog?lat=${ADDRESS.lat}&lng=${ADDRESS.lng}`);
  expect(r.status).toBe(200);
  cat = r.body;
});

afterEach(() => vi.restoreAllMocks());

describe('catalogue', () => {
  it('is public, complete and idempotently seeded', async () => {
    // All 12 original restaurants still deliver to Connaught Place, alongside the
    // new Delhi NCR ones nearby; nothing from another city is listed.
    for (const s of LEGACY) expect(rest(s).serviceable, s).toBe(true);
    for (const r of cat.restaurants) expect(r.city).toBe('Delhi NCR');
    expect(cat.items.length).toBeGreaterThanOrEqual(80);
    expect(cat.categories.length).toBeGreaterThanOrEqual(12);
    expect(rest('spice-route').distance_km).toBeLessThan(2);
    expect(rest('spice-route').delivery_minutes.min).toBeGreaterThan(10);
    // every item photo key resolves to a photo id
    for (const i of cat.items as unknown as { image: string }[])
      expect(cat.photos[i.image], i.image).toBeTypeOf('number');
    const again = await seedCatalog(env.DB, loadConfig(env));
    expect(again).toMatchObject({ accounts_created: 0, profiles_created: 0, items_created: 0 });
    const page = await call('GET', '/api/catalog/restaurants/pasta-piazza');
    expect(page.status).toBe(200);
    expect(page.body.items.find((i: Item) => i.slug === 'margherita').options.map((g: { id: string }) => g.id)).toEqual(
      ['size', 'crust', 'toppings'],
    );
    expect((await call('GET', '/api/catalog/restaurants/nope')).status).toBe(404);
  });

  it('seeded restaurant accounts can sign in with the demo password', async () => {
    const r = await login('restaurant12@tomato.local');
    expect(r.user.actor_id).toBe(rest('udupi-leaf').id);
  });
});

describe('server-side pricing', () => {
  it('prices from the menu, options, coupon and GST — never from the client', async () => {
    const token = a.customers[0]!.token;
    const q = await call('POST', '/api/checkout/quote', {
      token,
      body: {
        restaurant_id: rest('pasta-piazza').id,
        items: [{ ...pizzaLine(), price: 1, unit_price: 1 }],
        coupon: 'tomato50',
      },
    });
    expect(q.status, JSON.stringify(q.body)).toBe(200);
    const unit = 299 + 290 + 99 + 60 + 40; // base + large + cheese burst + cheese + olives
    expect(q.body.lines[0]).toMatchObject({ unit_price: unit, quantity: 2, line_total: unit * 2 });
    expect(q.body.lines[0].label).toBe('Margherita (Large (13"), Cheese burst, Extra cheese, Black olives)');
    expect(q.body.subtotal).toBe(unit * 2);
    expect(q.body.discount).toBe(100); // 50% capped at ₹100
    expect(q.body.coupon).toMatchObject({ code: 'TOMATO50', valid: true });
    expect(q.body.tax).toBe(Math.round((unit * 2 - 100) * 0.05));
    expect(q.body.total).toBe(unit * 2 - 100 + rest('pasta-piazza').delivery_fee + q.body.tax);
  });

  it('applies coupon rules', async () => {
    const token = a.customers[0]!.token;
    const masala = { menu_item_id: item('udupi-leaf', 'masala-dosa').id, quantity: 1 };
    const flat = await call('POST', '/api/checkout/quote', {
      token,
      body: { restaurant_id: rest('udupi-leaf').id, items: [masala], coupon: 'FLAT120' },
    });
    expect(flat.body.coupon).toMatchObject({ valid: false });
    expect(flat.body.coupon.message).toMatch(/more to use FLAT120/);
    expect(flat.body.discount).toBe(0);
    const free = await call('POST', '/api/checkout/quote', {
      token,
      body: { restaurant_id: rest('udupi-leaf').id, items: [{ ...masala, quantity: 3 }], coupon: 'FREEDEL' },
    });
    expect(free.body.delivery_discount).toBe(rest('udupi-leaf').delivery_fee);
    expect(free.body.total).toBe(149 * 3 + Math.round(149 * 3 * 0.05));
    const bogus = await call('POST', '/api/checkout/quote', {
      token,
      body: { restaurant_id: rest('udupi-leaf').id, items: [masala], coupon: 'FREEFOOD' },
    });
    expect(bogus.body.coupon).toMatchObject({ valid: false, message: 'This coupon code is not valid' });
  });

  it('rejects invalid options, foreign items and non-customers', async () => {
    const token = a.customers[0]!.token;
    const pid = rest('pasta-piazza').id;
    const pizza = item('pasta-piazza', 'margherita').id;
    const bad = async (items: unknown[], code: string, status = 422) => {
      const r = await call('POST', '/api/checkout/quote', { token, body: { restaurant_id: pid, items } });
      expect(r.status, JSON.stringify(r.body)).toBe(status);
      expect(r.body.error.code).toBe(code);
    };
    await bad([{ menu_item_id: pizza, quantity: 1, options: { crust: ['thin'] } }], 'OPTION_REQUIRED');
    await bad(
      [{ menu_item_id: pizza, quantity: 1, options: { size: ['regular', 'large'], crust: ['thin'] } }],
      'INVALID_OPTION',
    );
    await bad([{ menu_item_id: pizza, quantity: 1, options: { size: ['huge'], crust: ['thin'] } }], 'INVALID_OPTION');
    await bad(
      [
        {
          menu_item_id: pizza,
          quantity: 1,
          options: {
            size: ['regular'],
            crust: ['thin'],
            toppings: ['cheese', 'olives', 'jalapeno', 'mushroom', 'cheese2'],
          },
        },
      ],
      'INVALID_OPTION',
    );
    await bad(
      [{ menu_item_id: pizza, quantity: 1, options: { size: ['regular'], crust: ['thin'], sauce: ['x'] } }],
      'INVALID_OPTION',
    );
    await bad([{ menu_item_id: item('udupi-leaf', 'masala-dosa').id, quantity: 1 }], 'ITEM_NOT_FOUND');
    await bad([{ menu_item_id: pizza, quantity: 0 }], 'VALIDATION_ERROR', 400);
    const rider = await call('POST', '/api/checkout/quote', {
      token: (await login('restaurant1@tomato.local')).token,
      body: { restaurant_id: pid, items: [pizzaLine()] },
    });
    expect(rider.status).toBe(403);
    expect(
      (await call('POST', '/api/checkout/quote', { body: { restaurant_id: pid, items: [pizzaLine()] } })).status,
    ).toBe(401);
  });
});

describe('checkout orders', () => {
  it('creates a server-priced pending-payment checkout (not an order), idempotently', async () => {
    const token = a.customers[0]!.token;
    const body = {
      restaurant_id: rest('pasta-piazza').id,
      items: [pizzaLine(1)],
      coupon: 'TOMATO50',
      address: ADDRESS,
      contact: CONTACT,
    };
    const k = key();
    const results = await Promise.all([1, 2, 3, 4, 5].map(() => checkout(token, body, k)));
    for (const r of results) expect(r.status, JSON.stringify(r.body)).toBe(201);
    const ids = new Set(results.map((r) => r.body.order.id));
    expect(ids.size).toBe(1);
    const { order, quote } = results[0]!.body;
    // Payment-first: a checkout is a pending-payment record, never a placed order.
    expect(order).toMatchObject({ status: 'AWAITING_PAYMENT', payment_status: 'PENDING', total: quote.total });
    expect(order.status).not.toBe('PLACED');
    const names = order.items.map((i: { name: string }) => i.name);
    expect(names).toContain('Delivery fee');
    expect(names).toContain('Taxes (GST 5%)');
    // No order exists yet: the order API, restaurants and dispatch cannot see it.
    expect((await call('GET', `/api/orders/${order.id}`, { token })).status).toBe(404);
    const orderRows = await env.DB.prepare('SELECT COUNT(*) AS n FROM orders WHERE id = ?')
      .bind(order.id)
      .first<{ n: number }>();
    expect(orderRows!.n).toBe(0);
    const pending = await call('GET', `/api/checkout/sessions/${order.id}`, { token });
    expect(pending.status).toBe(200);
    expect(pending.body.checkout).toMatchObject({
      status: 'AWAITING_PAYMENT',
      payment_status: 'PENDING',
      order_id: null,
    });
    expect(pending.body.details.pricing).toMatchObject({
      subtotal: quote.subtotal,
      discount: 100,
      coupon: 'TOMATO50',
      total: quote.total,
    });
    expect(pending.body.details.contact).toMatchObject({ name: 'Asha Verma', phone: '9876543210', label: 'Home' });
    expect(pending.body.details.restaurant.slug).toBe('pasta-piazza');
    expect(pending.body.order.timestamps.paid_at).toBeNull();
    // The restaurant cannot read an unpaid checkout, nor can another customer.
    const owner = await login('restaurant4@tomato.local');
    expect((await call('GET', `/api/checkout/sessions/${order.id}`, { token: owner.token })).status).toBe(403);
    expect((await call('GET', `/api/orders/${order.id}/details`, { token: owner.token })).status).toBe(404);
    const restaurantOrders = await call('GET', '/api/orders?limit=100', { token: owner.token });
    expect(restaurantOrders.body.orders.map((o: { id: string }) => o.id)).not.toContain(order.id);
    expect((await call('GET', `/api/checkout/sessions/${order.id}`, { token: a.customers[1]!.token })).status).toBe(
      403,
    );
    // It is listed among the customer's unpaid checkouts.
    const mine = await call('GET', '/api/checkout/sessions', { token });
    expect(mine.body.checkouts.map((o: { id: string }) => o.id)).toContain(order.id);
    const count = await env.DB.prepare('SELECT COUNT(*) AS n FROM order_checkouts WHERE order_id = ?')
      .bind(order.id)
      .first<{ n: number }>();
    expect(count!.n).toBe(0);
  });

  it('refuses stale totals, invalid coupons, bad phones, closed restaurants and far addresses', async () => {
    const token = a.customers[1]!.token;
    const base = {
      restaurant_id: rest('udupi-leaf').id,
      items: [{ menu_item_id: item('udupi-leaf', 'masala-dosa').id, quantity: 2 }],
      address: ADDRESS,
      contact: CONTACT,
    };
    const changed = await checkout(token, { ...base, expected_total: 1 });
    expect(changed.status).toBe(409);
    expect(changed.body.error.code).toBe('PRICE_CHANGED');
    expect(changed.body.error.details.quote.total).toBeGreaterThan(1);
    const coupon = await checkout(token, { ...base, coupon: 'FLAT120' });
    expect(coupon.status).toBe(422);
    expect(coupon.body.error.code).toBe('COUPON_INVALID');
    expect((await checkout(token, { ...base, contact: { name: 'A B', phone: '12345' } })).status).toBe(400);
    const far = await checkout(token, { ...base, address: { ...ADDRESS, lat: 19.076, lng: 72.8777 } });
    expect(far.status).toBe(422);
    expect(far.body.error.code).toBe('OUT_OF_DELIVERY_AREA');
    const owner = await login('restaurant12@tomato.local');
    expect((await call('POST', '/api/partner/settings', { token: owner.token, body: { is_open: false } })).status).toBe(
      200,
    );
    const closed = await checkout(token, base);
    expect(closed.status).toBe(409);
    expect(closed.body.error.code).toBe('RESTAURANT_CLOSED');
    expect((await call('POST', '/api/partner/settings', { token: owner.token, body: { is_open: true } })).status).toBe(
      200,
    );
    const ok = await checkout(token, { ...base, expected_total: changed.body.error.details.quote.total });
    expect(ok.status).toBe(201);
  });
});

describe('Razorpay (test mode)', () => {
  /**
   * Razorpay API stub: order creation, plus the payment lookup and capture the
   * Worker does after the Checkout signature. Register payments with pay().
   */
  function stubRazorpay() {
    const real = globalThis.fetch;
    const payments = new Map<string, { order_id: string; amount: number; currency: string; status: string }>();
    const calls: { url: string; auth: string | null; body: { amount: number; currency: string; receipt: string } }[] =
      [];
    const lookups: string[] = [];
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input instanceof Request ? input.url : input);
      if (!url.startsWith('https://api.razorpay.com/')) return real(input, init);
      const m = url.match(/\/v1\/payments\/([^/]+)(\/capture)?$/);
      if (m) {
        lookups.push(url);
        const p = payments.get(decodeURIComponent(m[1]!));
        if (!p) return Response.json({ error: { code: 'BAD_REQUEST_ERROR' } }, { status: 400 });
        if (m[2]) p.status = 'captured';
        return Response.json({ id: m[1], ...p });
      }
      const body = JSON.parse(String(init?.body));
      calls.push({ url, auth: new Headers(init?.headers).get('Authorization'), body });
      return Response.json({
        id: `order_T${crypto.randomUUID().replace(/-/g, '').slice(0, 12)}`,
        amount: body.amount,
        currency: 'INR',
        status: 'created',
      });
    });
    return Object.assign(calls, {
      lookups,
      pay: (id: string, order_id: string, amount: number, status = 'captured', currency = 'INR') =>
        payments.set(id, { order_id, amount, currency, status }),
    });
  }

  async function placedOrder(customer = 2) {
    const r = await checkout(a.customers[customer]!.token, {
      restaurant_id: rest('burger-barn').id,
      items: [
        { menu_item_id: item('burger-barn', 'classic-smash-burger').id, quantity: 2, options: { addons: ['cheese'] } },
      ],
      address: ADDRESS,
      contact: CONTACT,
    });
    expect(r.status, JSON.stringify(r.body)).toBe(201);
    return r.body.order as { id: string; total: number };
  }

  it('exposes only the key id and mode, never a secret', async () => {
    const r = await call('GET', '/api/payments/razorpay/config');
    expect(r.body).toEqual({
      provider: 'razorpay',
      enabled: true,
      mode: 'test',
      key_id: 'rzp_test_TomatoUnitTest',
      reason: null,
    });
    expect(JSON.stringify(r.body)).not.toContain('secret');
  });

  it('accepts Razorpay TEST keys only: live keys are always refused, with no override', () => {
    const live = { RAZORPAY_KEY_ID: 'rzp_live_AbCdEf123456', RAZORPAY_KEY_SECRET: 's' } as never;
    expect(razorpayConfig(live)).toMatchObject({ enabled: false, mode: 'test', reason: 'LIVE_KEYS_REFUSED' });
    // the old opt-in variable no longer exists: still refused
    expect(razorpayConfig({ ...(live as object), RAZORPAY_ALLOW_LIVE: 'true' } as never)).toMatchObject({
      enabled: false,
      reason: 'LIVE_KEYS_REFUSED',
    });
    for (const bad of ['pk_test_123456', 'rzp_test_', 'rzp_test_<script>', 'RZP_TEST_ABCDEFG']) {
      expect(razorpayConfig({ RAZORPAY_KEY_ID: bad, RAZORPAY_KEY_SECRET: 's' } as never)).toMatchObject({
        enabled: false,
        reason: 'INVALID_KEY_ID',
      });
    }
    expect(
      razorpayConfig({ RAZORPAY_KEY_ID: 'rzp_test_AbCdEf123456', RAZORPAY_KEY_SECRET: 's' } as never),
    ).toMatchObject({
      enabled: true,
      mode: 'test',
      reason: null,
    });
    expect(razorpayConfig({ RAZORPAY_KEY_ID: 'rzp_test_AbCdEf123456' } as never)).toMatchObject({
      enabled: false,
      reason: 'NOT_CONFIGURED',
    });
    expect(razorpayConfig({} as never)).toMatchObject({ enabled: false, reason: 'NOT_CONFIGURED' });
  });

  it('creates one Razorpay order per TOMATO order, verifies the signature, and applies the payment once', async () => {
    const calls = stubRazorpay();
    const order = await placedOrder();
    const token = a.customers[2]!.token;
    const [c1, c2] = await Promise.all([
      call('POST', '/api/payments/razorpay/order', { token, body: { order_id: order.id } }),
      call('POST', '/api/payments/razorpay/order', { token, body: { order_id: order.id } }),
    ]);
    expect(c1.status, JSON.stringify(c1.body)).toBe(200);
    expect(c2.body.razorpay_order_id).toBe(c1.body.razorpay_order_id); // concurrent clicks share one open attempt
    expect(c1.body).toMatchObject({
      key_id: 'rzp_test_TomatoUnitTest',
      amount: order.total * 100,
      currency: 'INR',
      mode: 'test',
    });
    expect(JSON.stringify(c1.body)).not.toContain(KEY_SECRET);
    expect(calls[0]!.auth).toBe(`Basic ${btoa(`rzp_test_TomatoUnitTest:${KEY_SECRET}`)}`);
    expect(calls[0]!.body).toMatchObject({ amount: order.total * 100, currency: 'INR', receipt: order.id });
    const again = await call('POST', '/api/payments/razorpay/order', { token, body: { order_id: order.id } });
    expect(again.body.razorpay_order_id).toBe(c1.body.razorpay_order_id);
    const open = await env.DB.prepare(
      "SELECT COUNT(*) AS n FROM payment_attempts WHERE order_id = ? AND status = 'CREATED'",
    )
      .bind(order.id)
      .first<{ n: number }>();
    expect(open!.n).toBe(1);

    const rzp = c1.body.razorpay_order_id as string;
    const forged = await call('POST', '/api/payments/razorpay/verify', {
      token,
      body: {
        order_id: order.id,
        razorpay_order_id: rzp,
        razorpay_payment_id: 'pay_Forged',
        razorpay_signature: 'a'.repeat(64),
      },
    });
    expect(forged.status).toBe(400);
    expect(forged.body.error.code).toBe('INVALID_PAYMENT_SIGNATURE');
    expect((await call('GET', `/api/orders/${order.id}`, { token })).status).toBe(404); // still no order
    expect(calls.lookups).toHaveLength(0); // a forged signature never reaches Razorpay

    calls.pay('pay_T1', rzp, order.total * 100);
    const sig = await checkoutSignature(KEY_SECRET, rzp, 'pay_T1');
    const body = { order_id: order.id, razorpay_order_id: rzp, razorpay_payment_id: 'pay_T1', razorpay_signature: sig };
    const ok = await call('POST', '/api/payments/razorpay/verify', { token, body });
    expect(ok.status, JSON.stringify(ok.body)).toBe(200);
    expect(ok.body).toMatchObject({
      verified: true,
      confirmation: 'confirmed',
      payment_status: 'SUCCEEDED',
      order_status: 'PLACED',
      outcome: 'processed',
      refund_required: false,
    });
    expect(calls.lookups).toEqual([`https://api.razorpay.com/v1/payments/pay_T1`]); // confirmed server-side
    expect((await call('GET', `/api/orders/${order.id}`, { token })).body).toMatchObject({
      status: 'PLACED',
      payment_status: 'SUCCEEDED',
    });
    const dup = await call('POST', '/api/payments/razorpay/verify', { token, body });
    expect(dup.status).toBe(200);
    expect(dup.body.outcome).toBe('duplicate');
    // The webhook for the same payment is also a no-op.
    const raw = JSON.stringify({
      event: 'payment.captured',
      payload: { payment: { entity: { id: 'pay_T1', order_id: rzp, amount: order.total * 100 } } },
    });
    const hook = await call('POST', '/api/payments/razorpay/webhook', {
      raw,
      headers: {
        'Content-Type': 'application/json',
        'X-Razorpay-Signature': await webhookSignature(WEBHOOK_SECRET, raw),
      },
    });
    expect(hook.status).toBe(200);
    expect(hook.body.outcome).toBe('duplicate');
    const events = await env.DB.prepare(
      "SELECT COUNT(*) AS n FROM payment_events WHERE order_id = ? AND status = 'PROCESSED'",
    )
      .bind(order.id)
      .first<{ n: number }>();
    expect(events!.n).toBe(1);
    // Paid: the restaurant can accept (orders_paid_before_accept), and paying again is refused.
    const owner = await login('restaurant8@tomato.local');
    expect((await setStatus(owner.token, order.id, 'ACCEPTED')).status).toBe(200);
    const repay = await call('POST', '/api/payments/razorpay/order', { token, body: { order_id: order.id } });
    expect(repay.status).toBe(409);
    expect(repay.body.error.code).toBe('ALREADY_PAID');
  });

  it('webhook: rejects bad signatures, applies payment.captured, records payment.failed', async () => {
    stubRazorpay();
    const order = await placedOrder();
    const token = a.customers[2]!.token;
    const rzp = (await call('POST', '/api/payments/razorpay/order', { token, body: { order_id: order.id } })).body
      .razorpay_order_id;
    const send = async (payload: unknown, secret = WEBHOOK_SECRET) => {
      const raw = JSON.stringify(payload);
      return call('POST', '/api/payments/razorpay/webhook', {
        raw,
        headers: { 'Content-Type': 'application/json', 'X-Razorpay-Signature': await webhookSignature(secret, raw) },
      });
    };
    const failed = await send({
      event: 'payment.failed',
      payload: {
        payment: {
          entity: {
            id: 'pay_F1',
            order_id: rzp,
            amount: order.total * 100,
            error_code: 'BAD_REQUEST_ERROR',
            error_description: 'Card declined',
          },
        },
      },
    });
    expect(failed.status).toBe(200);
    const attempt = await env.DB.prepare(
      'SELECT status, error_reason FROM payment_attempts WHERE provider_order_id = ?',
    )
      .bind(rzp)
      .first();
    expect(attempt).toMatchObject({ status: 'FAILED', error_reason: 'Card declined' });
    expect(
      (
        await send(
          {
            event: 'payment.captured',
            payload: { payment: { entity: { id: 'pay_C1', order_id: rzp, amount: order.total * 100 } } },
          },
          'wrong',
        )
      ).status,
    ).toBe(401);
    const short = await send({
      event: 'payment.captured',
      payload: { payment: { entity: { id: 'pay_C1', order_id: rzp, amount: 100 } } },
    });
    expect(short.status).toBe(422);
    const captured = await send({
      event: 'payment.captured',
      payload: { payment: { entity: { id: 'pay_C1', order_id: rzp, amount: order.total * 100 } } },
    });
    expect(captured.status).toBe(200);
    expect(captured.body.outcome).toBe('processed');
    expect((await call('GET', `/api/orders/${order.id}`, { token })).body.payment_status).toBe('SUCCEEDED');
    expect((await call('POST', '/api/payments/razorpay/webhook', { raw: '{}' })).status).toBe(401);
  });

  it("another customer cannot start, verify or cancel a Razorpay payment for someone else's order", async () => {
    stubRazorpay();
    const order = await placedOrder(2);
    const owner = a.customers[2]!.token;
    const intruder = a.customers[0]!.token;
    const rzp = (await call('POST', '/api/payments/razorpay/order', { token: owner, body: { order_id: order.id } }))
      .body.razorpay_order_id;
    const start = await call('POST', '/api/payments/razorpay/order', { token: intruder, body: { order_id: order.id } });
    expect(start.status).toBe(403);
    const paymentId = 'pay_Intruder01';
    const verify = await call('POST', '/api/payments/razorpay/verify', {
      token: intruder,
      body: {
        order_id: order.id,
        razorpay_order_id: rzp,
        razorpay_payment_id: paymentId,
        razorpay_signature: await checkoutSignature(KEY_SECRET, rzp, paymentId),
      },
    });
    expect(verify.status).toBe(403);
    const cancel = await call('POST', '/api/payments/razorpay/failure', {
      token: intruder,
      body: { order_id: order.id, razorpay_order_id: rzp, reason: 'cancelled' },
    });
    expect(cancel.status).toBe(403);
    expect(
      (await call('POST', `/api/checkout/sessions/${order.id}/cancel`, { token: intruder, body: {} })).status,
    ).toBe(403);
    const row = await env.DB.prepare('SELECT status, payment_status FROM checkout_sessions WHERE id = ?')
      .bind(order.id)
      .first<{ status: string; payment_status: string }>();
    expect(row).toMatchObject({ status: 'AWAITING_PAYMENT', payment_status: 'PENDING' });
    const orders = await env.DB.prepare('SELECT COUNT(*) AS n FROM orders WHERE id = ?')
      .bind(order.id)
      .first<{ n: number }>();
    expect(orders!.n).toBe(0);
  });

  it('webhook: a captured payment with the wrong amount is refused and the order stays unpaid', async () => {
    stubRazorpay();
    const order = await placedOrder();
    const token = a.customers[2]!.token;
    const rzp = (await call('POST', '/api/payments/razorpay/order', { token, body: { order_id: order.id } })).body
      .razorpay_order_id;
    const raw = JSON.stringify({
      event: 'payment.captured',
      payload: { payment: { entity: { id: 'pay_Short01', order_id: rzp, amount: order.total * 100 - 100 } } },
    });
    const r = await call('POST', '/api/payments/razorpay/webhook', {
      raw,
      headers: {
        'Content-Type': 'application/json',
        'X-Razorpay-Signature': await webhookSignature(WEBHOOK_SECRET, raw),
      },
    });
    expect(r.status).toBe(422);
    expect(r.body.error.code).toBe('AMOUNT_MISMATCH');
    const row = await env.DB.prepare('SELECT status, payment_status FROM checkout_sessions WHERE id = ?')
      .bind(order.id)
      .first<{ status: string; payment_status: string }>();
    expect(row).toMatchObject({ status: 'AWAITING_PAYMENT', payment_status: 'PENDING' });
    expect((await call('GET', `/api/orders/${order.id}`, { token })).status).toBe(404);
  });

  it('cancelled checkout keeps the order payable with a new attempt', async () => {
    const calls = stubRazorpay();
    const order = await placedOrder();
    const token = a.customers[2]!.token;
    const first = (await call('POST', '/api/payments/razorpay/order', { token, body: { order_id: order.id } })).body
      .razorpay_order_id;
    const cancel = await call('POST', '/api/payments/razorpay/failure', {
      token,
      body: { order_id: order.id, razorpay_order_id: first, reason: 'cancelled' },
    });
    expect(cancel.body).toMatchObject({ recorded: true, payment_status: 'PENDING', retry_allowed: true });
    const second = (await call('POST', '/api/payments/razorpay/order', { token, body: { order_id: order.id } })).body
      .razorpay_order_id;
    expect(second).not.toBe(first);
    expect(calls).toHaveLength(2);
    expect(
      (
        await call('POST', '/api/payments/razorpay/order', {
          token: a.customers[0]!.token,
          body: { order_id: order.id },
        })
      ).status,
    ).toBe(403);
  });
});

describe('restaurant dashboard', () => {
  it('manages its own menu, and price changes reach checkout', async () => {
    const owner = await login('restaurant5@tomato.local');
    const menu = await call('GET', '/api/partner/menu', { token: owner.token });
    expect(menu.status).toBe(200);
    const chai = menu.body.items.find((i: Item) => i.slug === 'cutting-masala-chai');
    const up = await call('POST', `/api/partner/menu/${chai.id}`, { token: owner.token, body: { price: 59 } });
    expect(up.body.price).toBe(59);
    const q = await call('POST', '/api/checkout/quote', {
      token: a.customers[0]!.token,
      body: {
        restaurant_id: owner.user.actor_id,
        items: [{ menu_item_id: chai.id, quantity: 1, options: { size: ['regular'], sugar: ['less'] } }],
      },
    });
    expect(q.body.subtotal).toBe(59);
    await call('POST', `/api/partner/menu/${chai.id}`, { token: owner.token, body: { is_available: false } });
    const off = await call('POST', '/api/checkout/quote', {
      token: a.customers[0]!.token,
      body: {
        restaurant_id: owner.user.actor_id,
        items: [{ menu_item_id: chai.id, quantity: 1, options: { size: ['regular'], sugar: ['less'] } }],
      },
    });
    expect(off.status).toBe(409);
    expect(off.body.error.code).toBe('ITEM_UNAVAILABLE');
    const created = await call('POST', '/api/partner/menu', {
      token: owner.token,
      body: {
        name: 'Kulhad Coffee',
        section: 'Chai & Coffee',
        category: 'beverages',
        price: 89,
        is_veg: true,
        image: 'latte',
      },
    });
    expect(created.status, JSON.stringify(created.body)).toBe(201);
    // Another restaurant cannot edit this menu.
    const other = await login('restaurant6@tomato.local');
    expect(
      (await call('POST', `/api/partner/menu/${chai.id}`, { token: other.token, body: { price: 1 } })).status,
    ).toBe(404);
    expect((await call('GET', '/api/partner/menu', { token: a.customers[0]!.token })).status).toBe(403);
    const stats = await call('GET', '/api/partner/stats', { token: owner.token });
    expect(stats.body).toMatchObject({
      all_time: expect.any(Object),
      today: expect.any(Object),
      by_status: expect.any(Object),
    });
  });
});

describe('customer account', () => {
  it('saves addresses and profile', async () => {
    const token = a.customers[1]!.token;
    const add = await call('POST', '/api/me/addresses', { token, body: ADDRESS });
    expect(add.status).toBe(201);
    expect(add.body.addresses[0]).toMatchObject({ label: 'Home', is_default: true });
    const work = await call('POST', '/api/me/addresses', {
      token,
      body: { ...ADDRESS, label: 'Work', address: 'Barakhamba Road, Delhi' },
    });
    const workId = work.body.addresses.find((x: { label: string }) => x.label === 'Work').id;
    const def = await call('POST', `/api/me/addresses/${workId}/default`, { token });
    expect(def.body.addresses[0]).toMatchObject({ label: 'Work', is_default: true });
    const del = await call('POST', `/api/me/addresses/${workId}/delete`, { token });
    expect(del.body.addresses).toHaveLength(1);
    expect((await call('POST', `/api/me/addresses/${workId}/delete`, { token })).status).toBe(404);
    const p = await call('POST', '/api/me/profile', { token, body: { name: 'Riya Sharma', phone: '+919811122233' } });
    expect(p.body).toMatchObject({ name: 'Riya Sharma', phone: '+919811122233', role: 'customer' });
  });
});

describe('rider availability', () => {
  it('going offline cancels the pending offer and re-offers the order to another rider', async () => {
    await parkAllRiders();
    const r = await actors({ riders: 2, restaurants: 1, customers: 1 });
    const [r1, r2] = r.riders;
    await place(r1!.id, r1!.token, NEAR.lat + 0.001, NEAR.lng);
    await place(r2!.id, r2!.token, NEAR.lat + 0.02, NEAR.lng);
    const { placeOrder, pay } = await import('./helpers');
    const order = await placeOrder(r.customers[0]!.token, r.restaurants[0]!.id);
    await pay(order.id, order.total);
    await setStatus(r.restaurants[0]!.token, order.id, 'ACCEPTED');
    await setStatus(r.restaurants[0]!.token, order.id, 'READY');
    const offers = (rid: string, token: string) =>
      call('GET', `/api/riders/${rid}/offers`, { token }).then((x) =>
        (x.body.offers as { order_id: string; status: string }[]).filter(
          (o) => o.order_id === order.id && o.status === 'PENDING',
        ),
      );
    await waitFor(async () => (await offers(r1!.id, r1!.token)).length > 0);
    expect(
      (await call('POST', `/api/riders/${r1!.id}/availability`, { token: r2!.token, body: { online: false } })).status,
    ).toBe(403);
    const off = await call('POST', `/api/riders/${r1!.id}/availability`, { token: r1!.token, body: { online: false } });
    expect(off.status, JSON.stringify(off.body)).toBe(200);
    expect(off.body).toMatchObject({ status: 'OFFLINE', offers_cancelled: 1 });
    expect(await offers(r1!.id, r1!.token)).toHaveLength(0);
    await waitFor(async () => (await offers(r2!.id, r2!.token)).length > 0);
    // A location ping brings the rider back online.
    await place(r1!.id, r1!.token, NEAR.lat + 0.001, NEAR.lng);
    expect((await call('GET', `/api/riders/${r1!.id}`, { token: r1!.token })).body.status).toBe('ONLINE');
  });
});

describe('admin dashboard', () => {
  it('serves overview and lists to admins only', async () => {
    const admin = await adminToken();
    for (const path of [
      '/api/admin/overview',
      '/api/admin/customers',
      '/api/admin/riders',
      '/api/admin/restaurants',
      '/api/admin/payments',
    ]) {
      const r = await call('GET', path, { token: admin });
      expect(r.status, path).toBe(200);
      expect((await call('GET', path, { token: a.customers[0]!.token })).status, path).toBe(403);
    }
    const ov = await call('GET', '/api/admin/overview', { token: admin });
    expect(ov.body).toMatchObject({
      users: expect.any(Object),
      orders: expect.any(Object),
      revenue: expect.any(Object),
      delivery: expect.any(Object),
    });
    const closed = await call('POST', `/api/admin/restaurants/${rest('dragon-wok').id}`, {
      token: admin,
      body: { is_open: false },
    });
    expect(closed.body).toEqual({ id: rest('dragon-wok').id, is_open: false });
    await call('POST', `/api/admin/restaurants/${rest('dragon-wok').id}`, { token: admin, body: { is_open: true } });
    const seed = await call('POST', '/api/admin/catalog/seed', { token: admin });
    expect(seed.body).toMatchObject({ restaurants: 182, accounts_created: 0, profiles_created: 0, items_created: 0 });
    const one = await call('POST', '/api/admin/catalog/seed?city=kochi', { token: admin });
    expect(one.body).toMatchObject({ restaurants: 7, cities: 1, profiles_created: 0, items_created: 0 });
    const bad = await call('POST', '/api/admin/catalog/seed?city=atlantis', { token: admin });
    expect(bad.status).toBe(422);
  });
});

describe('storefront OpenAPI', () => {
  it('documents every storefront route and nothing else', async () => {
    const { storefrontPaths } = await import('../src/docs/storefront-openapi');
    const { default: storefront } = await import('../src/http/storefront.ts?raw');
    const { default: oauth } = await import('../src/http/oauth-routes.ts?raw');
    const mounted = [...`${String(storefront)}\n${String(oauth)}`.matchAll(/app\.(get|post)\(\s*'([^']+)'/g)]
      .map((m) => `${m[1]} ${m[2]!.replace(/:(\w+)/g, '{$1}')}`)
      .sort();
    const documented = Object.entries(storefrontPaths)
      .flatMap(([p, ops]) => Object.keys(ops).map((m) => `${m} ${p}`))
      .sort();
    expect(documented).toEqual(mounted);
  });

  it('serves the merged spec at /openapi.json without changing the shared paths', async () => {
    const spec = (await call('GET', '/openapi.json')).body as { paths: Record<string, unknown> };
    expect(spec.paths['/api/payments/webhook']).toBeDefined();
    expect(spec.paths['/api/checkout/orders']).toBeDefined();
    expect(spec.paths['/api/payments/razorpay/verify']).toBeDefined();
    expect(spec.paths['/api/auth/oauth/{provider}/start']).toBeDefined();
  });
});

describe('storefront page headers', () => {
  it('lets Razorpay Checkout load while keeping the API locked down', async () => {
    const page = await call('GET', '/restaurant/spice-route');
    expect(page.status).toBe(200);
    const csp = page.headers.get('Content-Security-Policy') ?? '';
    expect(csp).toContain("script-src 'self' https://checkout.razorpay.com;");
    expect(csp).toContain('frame-src https://api.razorpay.com https://checkout.razorpay.com');
    expect(csp).toContain("img-src 'self' data: https://images.pexels.com");
    expect(csp).not.toContain("'unsafe-eval'");
    expect(csp).not.toMatch(/script-src[^;]*'unsafe-inline'/);
    expect(page.headers.get('Referrer-Policy')).toBe('strict-origin-when-cross-origin');
    const api = await call('GET', '/api/catalog');
    expect(api.headers.get('Referrer-Policy')).toBe('no-referrer');
    expect(api.headers.get('Content-Security-Policy')).toBe("default-src 'none'; frame-ancestors 'none'");
  });
});

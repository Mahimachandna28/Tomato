import { env, exports } from 'cloudflare:workers';
import { expect } from 'vitest';
import { buildSignatureHeader } from '../src/payments/signature';

export const SECRET = 'whsec_aiopen_r2_test';
export const NEAR = { lat: 28.6315, lng: 77.2167 };

export interface Res<T = any> {
  status: number;
  body: T;
  headers: Headers;
}

export async function call<T = any>(
  method: string,
  path: string,
  opts: { token?: string; body?: unknown; headers?: Record<string, string>; raw?: string } = {},
): Promise<Res<T>> {
  const headers: Record<string, string> = { ...(opts.headers ?? {}) };
  if (opts.token) headers.Authorization = `Bearer ${opts.token}`;
  let body: string | undefined = opts.raw;
  if (opts.body !== undefined) {
    headers['Content-Type'] = 'application/json';
    body = JSON.stringify(opts.body);
  }
  const res = await (exports as unknown as { default: Fetcher }).default.fetch(
    // redirects are returned, not followed, so tests can check the Location header
    new Request(`https://tomato.test${path}`, { method, headers, body, redirect: 'manual' }),
  );
  const text = await res.text();
  let parsed: unknown = text;
  try {
    parsed = text ? JSON.parse(text) : null;
  } catch {
    /* not JSON */
  }
  return { status: res.status, body: parsed as T, headers: res.headers };
}

export interface Actors {
  riders: { id: string; token: string; capacity: number }[];
  restaurants: { id: string; token: string }[];
  customers: { id: string; token: string }[];
}

let actorCalls = 0;
/** Creates actors through the evaluator endpoint. Riders are placed online near `near`. */
export async function actors(
  counts: { riders?: number; restaurants?: number; customers?: number; rider_capacity?: number },
  near = NEAR,
): Promise<Actors> {
  // A distinct client IP per call, like separate evaluator runs: the per-IP rate limit on
  // this endpoint is tested on its own in test/eval-security.test.ts.
  const ip = `100.64.${Math.floor(actorCalls / 250) % 250}.${(actorCalls++ % 250) + 1}`;
  const r = await call<Actors>('POST', '/api/eval/actors', {
    body: { ...counts, near },
    headers: { 'cf-connecting-ip': ip },
  });
  expect(r.status, JSON.stringify(r.body)).toBe(201);
  return r.body;
}

/** Puts a rider at an exact position (D1 clock = now). */
export async function place(riderId: string, token: string, lat: number, lng: number) {
  const r = await call('POST', `/api/riders/${riderId}/location`, { token, body: { lat, lng } });
  expect(r.status, JSON.stringify(r.body)).toBe(200);
}

/** Takes riders out of dispatch (stale position far away), so tests control who is eligible. */
export async function parkAllRiders() {
  // Close open work from earlier tests so delayed queue retries cannot grab this test's riders.
  await env.DB.batch([
    env.DB.prepare("UPDATE delivery_offers SET status = 'CANCELLED' WHERE status = 'PENDING'"),
    env.DB.prepare("UPDATE rider_assignments SET status = 'CANCELLED' WHERE status = 'ACTIVE'"),
    env.DB.prepare(
      "UPDATE orders SET status = 'CANCELLED', dispatch_status = 'CLOSED', cancelled_at = 1 WHERE status NOT IN ('DELIVERED', 'CANCELLED')",
    ),
    env.DB.prepare("UPDATE riders SET status = 'OFFLINE', last_seen_at = 0, active_count = 0"),
  ]);
}

/** Inserts a PENDING offer directly (simulates a stale or duplicated offer row). */
export function forgeOffer(id: string, orderId: string, riderId: string) {
  return env.DB.prepare(
    `INSERT INTO delivery_offers (id, order_id, rider_id, status, score, distance_km, expires_at, created_at, updated_at)
     VALUES (?, ?, ?, 'PENDING', 1, 0.5, CAST(unixepoch('subsec')*1000 AS INTEGER) + 30000,
             CAST(unixepoch('subsec')*1000 AS INTEGER), CAST(unixepoch('subsec')*1000 AS INTEGER))`,
  )
    .bind(id, orderId, riderId)
    .run();
}

let keyN = 0;
export async function placeOrder(customer: string, restaurantId: string, extra: Record<string, unknown> = {}) {
  const r = await call('POST', '/api/orders', {
    token: customer,
    headers: { 'Idempotency-Key': `k-${Date.now()}-${keyN++}-${Math.random()}` },
    body: {
      restaurant_id: restaurantId,
      items: [{ name: 'Paneer Tikka', unit_price: 210, quantity: 2 }],
      delivery: { lat: NEAR.lat + 0.01, lng: NEAR.lng + 0.01 },
      ...extra,
    },
  });
  expect(r.status, JSON.stringify(r.body)).toBe(201);
  return r.body as { id: string; total: number; status: string };
}

let evtN = 0;
export async function pay(
  orderId: string,
  amount: number,
  opts: { id?: string; type?: string; secret?: string; ts?: number } = {},
) {
  const event = {
    id: opts.id ?? `evt_test_${Date.now()}_${evtN++}`,
    type: opts.type ?? 'payment.succeeded',
    data: { order_id: orderId, amount },
  };
  const raw = JSON.stringify(event);
  const sig = await buildSignatureHeader(opts.secret ?? SECRET, raw, opts.ts);
  return call('POST', '/api/payments/webhook', {
    raw,
    headers: { 'X-Signature': sig, 'Content-Type': 'application/json' },
  });
}

export async function setStatus(token: string, orderId: string, status: string, reason?: string) {
  return call('POST', `/api/orders/${orderId}/status`, { token, body: reason ? { status, reason } : { status } });
}

/** Order through PLACED -> paid -> ACCEPTED -> READY. */
export async function readyOrder(a: Actors, restaurantIdx = 0, customerIdx = 0) {
  const restaurant = a.restaurants[restaurantIdx]!;
  const order = await placeOrder(a.customers[customerIdx]!.token, restaurant.id);
  expect((await pay(order.id, order.total)).status).toBe(200);
  expect((await setStatus(restaurant.token, order.id, 'ACCEPTED')).status).toBe(200);
  expect((await setStatus(restaurant.token, order.id, 'READY')).status).toBe(200);
  return order;
}

export const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** Polls until fn returns a truthy value (queue consumer and alarms are asynchronous). */
export async function waitFor<T>(
  fn: () => Promise<T | null | undefined | false>,
  timeoutMs = 15_000,
  stepMs = 150,
): Promise<T> {
  const end = Date.now() + timeoutMs;
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() > end) throw new Error('waitFor timed out');
    await sleep(stepMs);
  }
}

export async function offersOf(rider: { id: string; token: string }) {
  const r = await call<{
    offers: { offer_id: string; order_id: string; expires_in_ms: number; batch_with_order_id?: string | null }[];
  }>('GET', `/api/riders/${rider.id}/offers`, { token: rider.token });
  expect(r.status).toBe(200);
  return r.body.offers;
}

export async function waitForOffer(rider: { id: string; token: string }, orderId: string, timeoutMs = 15_000) {
  return waitFor(async () => (await offersOf(rider)).find((o) => o.order_id === orderId), timeoutMs);
}

export const db = () => env.DB;

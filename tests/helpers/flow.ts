import type { Express } from 'express';
import { createCustomer, createRestaurant, createRider, DELHI } from './factories';
import { placeOrder, setStatus } from './orders';
import { payOrder } from './payments';
import { ping } from './location';

/** Polls until fn returns a truthy value (deterministic sync instead of fixed sleeps). */
export async function waitFor<T>(
  fn: () => Promise<T | null | undefined | false>,
  timeoutMs = 10_000,
  everyMs = 25,
): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() > deadline) throw new Error(`waitFor timed out after ${timeoutMs}ms`);
    await new Promise((r) => setTimeout(r, everyMs));
  }
}

/** Customer places, webhook pays, restaurant accepts and marks READY — all through the real API. */
export async function readyOrder(
  app: Express,
  opts: {
    restaurant?: Awaited<ReturnType<typeof createRestaurant>>;
    customer?: Awaited<ReturnType<typeof createCustomer>>;
    total?: number;
    delivery?: { lat: number; lng: number };
  } = {},
) {
  const restaurant = opts.restaurant ?? (await createRestaurant());
  const customer = opts.customer ?? (await createCustomer());
  const total = opts.total ?? 500;
  const created = await placeOrder(app, customer.token, restaurant.id, { total, delivery: opts.delivery });
  if (created.status !== 201) throw new Error(`order create failed ${created.status} ${JSON.stringify(created.body)}`);
  const orderId: string = created.body.id;
  await payOrder(app, orderId, total);
  const acc = await setStatus(app, restaurant.token, orderId, 'ACCEPTED');
  if (acc.status !== 200) throw new Error(`accept failed ${JSON.stringify(acc.body)}`);
  const ready = await setStatus(app, restaurant.token, orderId, 'READY');
  if (ready.status !== 200) throw new Error(`ready failed ${JSON.stringify(ready.body)}`);
  return { orderId, restaurant, customer };
}

/** Creates a rider and sends one GPS ping at the given offset (km-ish via degrees) from DELHI. */
export async function onlineRider(app: Express, dLat = 0.005, dLng = 0, capacity = 2) {
  const r = await createRider(capacity);
  const res = await ping(app, r.id, r.token, DELHI.lat + dLat, DELHI.lng + dLng);
  if (res.status !== 200) throw new Error(`ping failed ${JSON.stringify(res.body)}`);
  return r;
}

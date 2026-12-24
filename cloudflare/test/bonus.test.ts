// Bonus features on the Cloudflare port: order batching and surge-aware
// dispatch (ported from the Node suite tests/integration/batching-surge.test.ts).
import { env } from 'cloudflare:workers';
import { describe, expect, it } from 'vitest';
import { coordinator } from '../src/dispatch/coordinator';
import { unwrap } from '../src/http/errors';
import {
  actors,
  call,
  db,
  NEAR,
  offersOf,
  parkAllRiders,
  place,
  readyOrder,
  setStatus,
  sleep,
  waitForOffer,
} from './helpers';

const RESTAURANT_B = { lat: NEAR.lat + 0.0018, lng: NEAR.lng }; // ~200 m from restaurant A

async function moveRestaurant(id: string, p: { lat: number; lng: number }) {
  await db().prepare('UPDATE restaurants SET lat = ?, lng = ? WHERE id = ?').bind(p.lat, p.lng, id).run();
}

/** Rider r1 sits at restaurant A carrying order 1 (assigned, READY); rider r2 is idle ~1.5 km away. */
async function carryingRider(capacity = 2) {
  await parkAllRiders();
  const a = await actors({ riders: 2, restaurants: 2, customers: 2, rider_capacity: capacity });
  const [r1, r2] = a.riders;
  await moveRestaurant(a.restaurants[0]!.id, NEAR);
  await moveRestaurant(a.restaurants[1]!.id, RESTAURANT_B);
  await place(r1!.id, r1!.token, NEAR.lat + 0.001, NEAR.lng);
  const first = await readyOrder(a, 0, 0);
  const offer = await waitForOffer(r1!, first.id);
  expect(
    (await call('POST', `/api/riders/${r1!.id}/offers/${offer.offer_id}/accept`, { token: r1!.token })).status,
  ).toBe(200);
  await place(r2!.id, r2!.token, NEAR.lat + 0.0135, NEAR.lng);
  return { a, r1: r1!, r2: r2!, first };
}

describe('order batching (bonus)', () => {
  it('offers a compatible second order to the rider at a nearby restaurant and batches both on accept', async () => {
    const { a, r1, first } = await carryingRider();
    const second = await readyOrder(a, 1, 1);
    const offer = await waitForOffer(r1, second.id);
    expect(offer.batch_with_order_id).toBe(first.id);
    const ev = await db()
      .prepare("SELECT payload FROM order_events WHERE order_id = ? AND type = 'dispatch.offer_created'")
      .bind(second.id)
      .first<{ payload: string }>();
    expect(JSON.parse(ev!.payload)).toMatchObject({ batched: true, batch_with_order_id: first.id });

    expect(
      (await call('POST', `/api/riders/${r1.id}/offers/${offer.offer_id}/accept`, { token: r1.token })).status,
    ).toBe(200);
    const rows = (
      await db()
        .prepare('SELECT id, batch_id, assigned_rider_id FROM orders WHERE id IN (?, ?)')
        .bind(first.id, second.id)
        .all<{ id: string; batch_id: string | null; assigned_rider_id: string }>()
    ).results;
    const batchIds = new Set(rows.map((r) => r.batch_id));
    expect(batchIds.size).toBe(1);
    expect([...batchIds][0]).toBeTruthy();
    expect(rows.every((r) => r.assigned_rider_id === r1.id)).toBe(true);
    const rider = await db()
      .prepare('SELECT active_count FROM riders WHERE id = ?')
      .bind(r1.id)
      .first<{ active_count: number }>();
    expect(rider!.active_count).toBe(2);

    // Delivered as two normal orders; capacity fully released.
    for (const id of [first.id, second.id]) expect((await setStatus(r1.token, id, 'PICKED_UP')).status).toBe(200);
    for (const id of [first.id, second.id]) expect((await setStatus(r1.token, id, 'DELIVERED')).status).toBe(200);
    const after = await db()
      .prepare('SELECT active_count FROM riders WHERE id = ?')
      .bind(r1.id)
      .first<{ active_count: number }>();
    expect(after!.active_count).toBe(0);
    const json = await call('GET', `/api/orders/${second.id}`, { token: a.customers[1]!.token });
    expect(json.body.batch_id).toBe([...batchIds][0]);
  });

  it('does not batch when the carried order is already picked up (the idle rider gets the offer)', async () => {
    const { a, r1, r2, first } = await carryingRider();
    expect((await setStatus(r1.token, first.id, 'PICKED_UP')).status).toBe(200);
    const second = await readyOrder(a, 1, 1);
    const offer = await waitForOffer(r2, second.id);
    expect(offer.batch_with_order_id ?? null).toBeNull();
  });

  it('never batches beyond rider capacity', async () => {
    const { a, r1, r2 } = await carryingRider(1);
    const second = await readyOrder(a, 1, 1);
    await waitForOffer(r2, second.id);
    expect((await offersOf(r1)).find((o) => o.order_id === second.id)).toBeUndefined();
  });
});

describe('surge-aware dispatch (bonus)', () => {
  it('records the surge level when READY demand outstrips nearby free riders', async () => {
    await parkAllRiders();
    const a = await actors({ riders: 1, restaurants: 1, customers: 1, rider_capacity: 1 });
    await moveRestaurant(a.restaurants[0]!.id, NEAR);
    const orders = [];
    for (let i = 0; i < 4; i++) orders.push(await readyOrder(a)); // no rider online yet
    await place(a.riders[0]!.id, a.riders[0]!.token, NEAR.lat + 0.002, NEAR.lng);
    unwrap(await coordinator(env).dispatch(orders[0]!.id));
    await sleep(200);
    const offer = await db()
      .prepare(
        `SELECT surge_level, id, order_id FROM delivery_offers WHERE order_id IN (?, ?, ?, ?) ORDER BY created_at LIMIT 1`,
      )
      .bind(...orders.map((o) => o.id))
      .first<{ surge_level: number; id: string; order_id: string }>();
    expect(offer!.surge_level).toBe(4); // 4 READY orders / 1 free rider
    const ev = await db()
      .prepare("SELECT payload FROM order_events WHERE order_id = ? AND type = 'dispatch.offer_created'")
      .bind(offer!.order_id)
      .first<{ payload: string }>();
    expect(JSON.parse(ev!.payload)).toMatchObject({ surge: true, surge_level: 4 });
  });

  it('does not flag surge when supply covers demand', async () => {
    await parkAllRiders();
    const a = await actors({ riders: 3, restaurants: 1, customers: 1 });
    await moveRestaurant(a.restaurants[0]!.id, NEAR);
    for (const [i, r] of a.riders.entries()) await place(r.id, r.token, NEAR.lat + 0.002 * (i + 1), NEAR.lng);
    const o = await readyOrder(a);
    await waitForOffer(a.riders[0]!, o.id).catch(() => null);
    const offer = await db()
      .prepare('SELECT surge_level FROM delivery_offers WHERE order_id = ? ORDER BY created_at LIMIT 1')
      .bind(o.id)
      .first<{ surge_level: number }>();
    expect(offer!.surge_level).toBeCloseTo(0.33, 2);
    const ev = await db()
      .prepare("SELECT payload FROM order_events WHERE order_id = ? AND type = 'dispatch.offer_created'")
      .bind(o.id)
      .first<{ payload: string }>();
    expect(JSON.parse(ev!.payload)).not.toHaveProperty('surge');
  });
});

describe('surge demand is isolated between the evaluator and real realms', () => {
  /** Turns a freshly created (evaluator) actor set into real-realm actors. */
  async function makeReal(a: Awaited<ReturnType<typeof actors>>) {
    await db().batch([
      ...a.riders.map((r) => db().prepare('UPDATE riders SET is_eval = 0 WHERE id = ?').bind(r.id)),
      ...a.restaurants.map((r) => db().prepare('UPDATE restaurants SET is_eval = 0 WHERE id = ?').bind(r.id)),
      ...a.customers.map((c) => db().prepare('UPDATE customers SET is_eval = 0 WHERE id = ?').bind(c.id)),
    ]);
  }

  /**
   * Three READY, unassigned orders of the "other" realm wait at the same spot as one READY order of the
   * "own" realm. Only the own realm's rider comes online; its offer must see a demand of 1, not 4.
   */
  async function surgeSeenBy(ownRealm: 'real' | 'eval') {
    await parkAllRiders();
    const own = await actors({ riders: 1, restaurants: 1, customers: 1, rider_capacity: 1 });
    const other = await actors({ riders: 1, restaurants: 1, customers: 1, rider_capacity: 1 });
    await makeReal(ownRealm === 'real' ? own : other);
    await moveRestaurant(own.restaurants[0]!.id, NEAR);
    await moveRestaurant(other.restaurants[0]!.id, { lat: NEAR.lat + 0.0005, lng: NEAR.lng });
    // nobody online while the orders become READY
    await db().prepare("UPDATE riders SET status = 'OFFLINE', last_seen_at = 0").run();
    for (let i = 0; i < 3; i++) await readyOrder(other);
    const mine = await readyOrder(own);
    const realms = await db()
      .prepare(
        `SELECT r.is_eval, count(*) AS n FROM orders o JOIN restaurants r ON r.id = o.restaurant_id
          WHERE o.status = 'READY' AND o.assigned_rider_id IS NULL GROUP BY r.is_eval ORDER BY r.is_eval`,
      )
      .all<{ is_eval: number; n: number }>();
    // both realms really have waiting demand in the same area
    expect(realms.results).toEqual(
      ownRealm === 'real'
        ? [
            { is_eval: 0, n: 1 },
            { is_eval: 1, n: 3 },
          ]
        : [
            { is_eval: 0, n: 3 },
            { is_eval: 1, n: 1 },
          ],
    );
    await place(own.riders[0]!.id, own.riders[0]!.token, NEAR.lat + 0.002, NEAR.lng);
    unwrap(await coordinator(env).dispatch(mine.id));
    await sleep(200);
    const offer = await db()
      .prepare('SELECT surge_level, rider_id FROM delivery_offers WHERE order_id = ? ORDER BY created_at LIMIT 1')
      .bind(mine.id)
      .first<{ surge_level: number; rider_id: string }>();
    expect(offer!.rider_id).toBe(own.riders[0]!.id);
    // the other realm's orders were never offered to this rider
    const leaked = await db()
      .prepare(
        `SELECT count(*) AS n FROM delivery_offers d JOIN orders o ON o.id = d.order_id
          WHERE d.rider_id = ? AND o.restaurant_id = ?`,
      )
      .bind(own.riders[0]!.id, other.restaurants[0]!.id)
      .first<{ n: number }>();
    expect(leaked!.n).toBe(0);
    const ev = await db()
      .prepare("SELECT payload FROM order_events WHERE order_id = ? AND type = 'dispatch.offer_created'")
      .bind(mine.id)
      .first<{ payload: string }>();
    return { level: offer!.surge_level, payload: JSON.parse(ev!.payload) as Record<string, unknown> };
  }

  it('evaluator READY orders do not raise surge for a real order', async () => {
    const { level, payload } = await surgeSeenBy('real');
    expect(level).toBe(1); // 1 real READY order / 1 free real rider (was 4 when evaluator orders leaked in)
    expect(payload).not.toHaveProperty('surge');
  });

  it('real READY orders do not raise surge for an evaluator order', async () => {
    const { level, payload } = await surgeSeenBy('eval');
    expect(level).toBe(1);
    expect(payload).not.toHaveProperty('surge');
  });
});

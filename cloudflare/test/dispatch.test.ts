import { env } from 'cloudflare:workers';
import { runDurableObjectAlarm } from 'cloudflare:test';
import { describe, expect, it } from 'vitest';
import { coordinator } from '../src/dispatch/coordinator';
import { unwrap } from '../src/http/errors';
import {
  actors,
  call,
  db,
  forgeOffer,
  NEAR,
  offersOf,
  parkAllRiders,
  place,
  readyOrder,
  setStatus,
  sleep,
  waitFor,
  waitForOffer,
} from './helpers';

const orderRow = (id: string) =>
  db()
    .prepare('SELECT status, dispatch_status, assigned_rider_id FROM orders WHERE id = ?')
    .bind(id)
    .first<{ status: string; dispatch_status: string; assigned_rider_id: string | null }>();
const activeCount = (riderId: string) =>
  db()
    .prepare('SELECT active_count FROM riders WHERE id = ?')
    .bind(riderId)
    .first<{ active_count: number }>()
    .then((r) => r!.active_count);

describe('dispatch', () => {
  it('READY triggers async dispatch to the nearest eligible rider via the queue', async () => {
    await parkAllRiders();
    const a = await actors({ riders: 2, restaurants: 1, customers: 1 });
    const rest = a.restaurants[0]!;
    const restRow = (await db()
      .prepare('SELECT lat, lng FROM restaurants WHERE id = ?')
      .bind(rest.id)
      .first<{ lat: number; lng: number }>())!;
    const [near, far] = a.riders;
    await place(near!.id, near!.token, restRow.lat + 0.001, restRow.lng);
    await place(far!.id, far!.token, restRow.lat + 0.03, restRow.lng);

    const o = await readyOrder(a);
    const offer = await waitForOffer(near!, o.id);
    expect(offer.expires_in_ms).toBeGreaterThan(0);
    expect((await offersOf(far!)).find((x) => x.order_id === o.id)).toBeUndefined();
    expect((await orderRow(o.id))!.dispatch_status).toBe('OFFERED');
  });

  it('accept assigns the order and reserves capacity; full lifecycle to DELIVERED releases it', async () => {
    await parkAllRiders();
    const a = await actors({ riders: 1, restaurants: 1, customers: 1, rider_capacity: 2 });
    const rider = a.riders[0]!;
    const o = await readyOrder(a);
    const offer = await waitForOffer(rider, o.id);
    const acc = await call('POST', `/api/riders/${rider.id}/offers/${offer.offer_id}/accept`, { token: rider.token });
    expect(acc.status).toBe(200);
    expect(acc.body).toMatchObject({
      offer_id: offer.offer_id,
      order_id: o.id,
      status: 'ACCEPTED',
      rider_id: rider.id,
    });
    expect(await activeCount(rider.id)).toBe(1);
    expect((await orderRow(o.id))!.assigned_rider_id).toBe(rider.id);

    expect((await setStatus(rider.token, o.id, 'PICKED_UP')).status).toBe(200);
    const done = await setStatus(rider.token, o.id, 'DELIVERED');
    expect(done.status).toBe(200);
    expect(done.body.status).toBe('DELIVERED');
    expect(await activeCount(rider.id)).toBe(0);
  });

  it('concurrent accepts of one offer create exactly one assignment (repeats are idempotent replays)', async () => {
    await parkAllRiders();
    const a = await actors({ riders: 1, restaurants: 1, customers: 1 });
    const rider = a.riders[0]!;
    const o = await readyOrder(a);
    const offer = await waitForOffer(rider, o.id);
    const results = await Promise.all(
      Array.from({ length: 10 }, () =>
        call('POST', `/api/riders/${rider.id}/offers/${offer.offer_id}/accept`, { token: rider.token }),
      ),
    );
    expect(results.every((r) => r.status === 200)).toBe(true);
    expect(new Set(results.map((r) => r.body.assignment_id)).size).toBe(1);
    expect(await activeCount(rider.id)).toBe(1);
    const n = await db()
      .prepare("SELECT count(*) AS n FROM rider_assignments WHERE order_id = ? AND status = 'ACTIVE'")
      .bind(o.id)
      .first<{ n: number }>();
    expect(n!.n).toBe(1);
    const ev = await db()
      .prepare("SELECT count(*) AS n FROM order_events WHERE order_id = ? AND type = 'rider.assigned'")
      .bind(o.id)
      .first<{ n: number }>();
    expect(ev!.n).toBe(1);
  });

  it('capacity race: a capacity-1 rider accepting two orders at once gets exactly one', async () => {
    await parkAllRiders();
    const a = await actors({ riders: 1, restaurants: 1, customers: 2, rider_capacity: 1 });
    const rider = a.riders[0]!;
    // Two READY orders; park the rider first so dispatch does not offer them, then forge one offer each.
    await db().prepare("UPDATE riders SET status = 'OFFLINE', last_seen_at = 0 WHERE id = ?").bind(rider.id).run();
    const o1 = await readyOrder(a, 0, 0);
    const o2 = await readyOrder(a, 0, 1);
    await sleep(500);
    await db()
      .prepare("UPDATE delivery_offers SET status = 'CANCELLED' WHERE order_id IN (?, ?) AND status = 'PENDING'")
      .bind(o1.id, o2.id)
      .run();
    await place(rider.id, rider.token, NEAR.lat, NEAR.lng);
    const f1 = crypto.randomUUID();
    const f2 = crypto.randomUUID();
    await forgeOffer(f1, o1.id, rider.id);
    await forgeOffer(f2, o2.id, rider.id);
    const [x, y] = await Promise.all([
      call('POST', `/api/riders/${rider.id}/offers/${f1}/accept`, { token: rider.token }),
      call('POST', `/api/riders/${rider.id}/offers/${f2}/accept`, { token: rider.token }),
    ]);
    expect([x.status, y.status].sort()).toEqual([200, 409]);
    expect([x, y].find((r) => r.status === 409)!.body.error.code).toBe('RIDER_AT_CAPACITY');
    expect(await activeCount(rider.id)).toBe(1);
  });

  it('an order is never assigned to two riders, even if a second offer exists', async () => {
    await parkAllRiders();
    const a = await actors({ riders: 2, restaurants: 1, customers: 1 });
    const o = await readyOrder(a);
    const first = await waitFor(async () => {
      for (const r of a.riders) {
        const f = (await offersOf(r)).find((x) => x.order_id === o.id);
        if (f) return { rider: r, offer: f };
      }
      return null;
    });
    const other = a.riders.find((r) => r.id !== first.rider.id)!;
    // The one-pending-offer-per-order index refuses a second live offer outright.
    const insertOffer = (id: string) => forgeOffer(id, o.id, other.id);
    await expect(insertOffer(crypto.randomUUID())).rejects.toThrow(/UNIQUE/);

    expect(
      (
        await call('POST', `/api/riders/${first.rider.id}/offers/${first.offer.offer_id}/accept`, {
          token: first.rider.token,
        })
      ).status,
    ).toBe(200);
    // Forge a stale offer for the other rider after assignment: accepting it must fail.
    const forged = crypto.randomUUID();
    await insertOffer(forged);
    const second = await call('POST', `/api/riders/${other.id}/offers/${forged}/accept`, { token: other.token });
    expect(second.status).toBe(409);
    expect(['ORDER_ALREADY_ASSIGNED', 'ORDER_NOT_READY', 'OFFER_NOT_PENDING']).toContain(second.body.error.code);
    const n = await db()
      .prepare("SELECT count(*) AS n FROM rider_assignments WHERE order_id = ? AND status = 'ACTIVE'")
      .bind(o.id)
      .first<{ n: number }>();
    expect(n!.n).toBe(1);
    expect(await activeCount(other.id)).toBe(0);
    expect((await orderRow(o.id))!.assigned_rider_id).toBe(first.rider.id);
  });

  it('never exceeds capacity: a full rider gets no offers and cannot accept', async () => {
    await parkAllRiders();
    const a = await actors({ riders: 1, restaurants: 1, customers: 2, rider_capacity: 1 });
    const rider = a.riders[0]!;
    const o1 = await readyOrder(a, 0, 0);
    const of1 = await waitForOffer(rider, o1.id);
    expect(
      (await call('POST', `/api/riders/${rider.id}/offers/${of1.offer_id}/accept`, { token: rider.token })).status,
    ).toBe(200);

    const o2 = await readyOrder(a, 0, 1);
    await sleep(1500);
    expect((await offersOf(rider)).find((x) => x.order_id === o2.id)).toBeUndefined();
    expect((await orderRow(o2.id))!.dispatch_status).toBe('NO_RIDER');

    // even a forged offer cannot push the rider over capacity
    const forged = crypto.randomUUID();
    await forgeOffer(forged, o2.id, rider.id);
    const r = await call('POST', `/api/riders/${rider.id}/offers/${forged}/accept`, { token: rider.token });
    expect(r.status).toBe(409);
    expect(r.body.error.code).toBe('RIDER_AT_CAPACITY');
    expect(await activeCount(rider.id)).toBe(1);
    await expect(db().prepare('UPDATE riders SET active_count = 2 WHERE id = ?').bind(rider.id).run()).rejects.toThrow(
      /CHECK constraint/,
    );
  });

  it('rejecting an offer retries with the next rider', async () => {
    await parkAllRiders();
    const a = await actors({ riders: 2, restaurants: 1, customers: 1 });
    const o = await readyOrder(a);
    const first = await waitFor(async () => {
      for (const r of a.riders) {
        const f = (await offersOf(r)).find((x) => x.order_id === o.id);
        if (f) return { rider: r, offer: f };
      }
      return null;
    });
    const rej = await call('POST', `/api/riders/${first.rider.id}/offers/${first.offer.offer_id}/reject`, {
      token: first.rider.token,
      body: { reason: 'busy' },
    });
    expect(rej.status).toBe(200);
    const other = a.riders.find((r) => r.id !== first.rider.id)!;
    const second = await waitForOffer(other, o.id);
    expect(second.offer_id).not.toBe(first.offer.offer_id);
  });

  it('offers expire after the TTL (DO alarm), late accept gets 410, and the next rider is offered', async () => {
    await parkAllRiders();
    const a = await actors({ riders: 2, restaurants: 1, customers: 1 });
    const o = await readyOrder(a);
    const first = await waitFor(async () => {
      for (const r of a.riders) {
        const f = (await offersOf(r)).find((x) => x.order_id === o.id);
        if (f) return { rider: r, offer: f };
      }
      return null;
    });
    // OFFER_TTL_SECONDS is 3 in tests
    await sleep(3500);
    await runDurableObjectAlarm(env.COORDINATOR.get(env.COORDINATOR.idFromName('global')));
    const status = await db()
      .prepare('SELECT status FROM delivery_offers WHERE id = ?')
      .bind(first.offer.offer_id)
      .first<{ status: string }>();
    expect(status!.status).toBe('EXPIRED');
    const late = await call('POST', `/api/riders/${first.rider.id}/offers/${first.offer.offer_id}/accept`, {
      token: first.rider.token,
    });
    expect(late.status).toBe(410);
    expect(late.body.error.code).toBe('OFFER_EXPIRED');
    const other = a.riders.find((r) => r.id !== first.rider.id)!;
    await waitForOffer(other, o.id);
  });

  it('duplicate dispatch jobs are harmless (one live offer per order)', async () => {
    await parkAllRiders();
    const a = await actors({ riders: 3, restaurants: 1, customers: 1 });
    const o = await readyOrder(a);
    await waitFor(async () => (await orderRow(o.id))!.dispatch_status === 'OFFERED');
    const stub = coordinator(env);
    const results = await Promise.all(Array.from({ length: 6 }, () => stub.dispatch(o.id)));
    for (const r of results) expect(unwrap(r).kind).toBe('offer_pending');
    for (let i = 0; i < 4; i++)
      await env.DISPATCH_QUEUE.send({
        job_id: crypto.randomUUID(),
        order_id: o.id,
        trigger: 'order_ready',
        attempt: 0,
      });
    await sleep(1500);
    const n = await db()
      .prepare("SELECT count(*) AS n FROM delivery_offers WHERE order_id = ? AND status = 'PENDING'")
      .bind(o.id)
      .first<{ n: number }>();
    expect(n!.n).toBe(1);
  });

  it('riders silent for 60 s are offline: excluded from dispatch and swept by maintenance', async () => {
    await parkAllRiders();
    const a = await actors({ riders: 1, restaurants: 1, customers: 1 });
    const rider = a.riders[0]!;
    // last ping 61 s ago (D1 clock)
    await db()
      .prepare("UPDATE riders SET last_seen_at = CAST(unixepoch('subsec')*1000 AS INTEGER) - 61000 WHERE id = ?")
      .bind(rider.id)
      .run();
    const profile = await call('GET', `/api/riders/${rider.id}`, { token: rider.token });
    expect(profile.body.status).toBe('OFFLINE');
    const o = await readyOrder(a);
    await sleep(1500);
    expect((await offersOf(rider)).find((x) => x.order_id === o.id)).toBeUndefined();
    unwrap(await coordinator(env).maintenance());
    const row = await db().prepare('SELECT status FROM riders WHERE id = ?').bind(rider.id).first<{ status: string }>();
    expect(row!.status).toBe('OFFLINE');

    // coming back online lets dispatch (cron/queue retry) find the rider
    await place(rider.id, rider.token, NEAR.lat, NEAR.lng);
    unwrap(await coordinator(env).maintenance());
    await waitForOffer(rider, o.id);
  });

  it('maintenance cancels pending offers of riders that went offline and re-dispatches', async () => {
    await parkAllRiders();
    const a = await actors({ riders: 2, restaurants: 1, customers: 1 });
    const o = await readyOrder(a);
    const first = await waitFor(async () => {
      for (const r of a.riders) {
        const f = (await offersOf(r)).find((x) => x.order_id === o.id);
        if (f) return { rider: r, offer: f };
      }
      return null;
    });
    await db()
      .prepare("UPDATE riders SET last_seen_at = CAST(unixepoch('subsec')*1000 AS INTEGER) - 61000 WHERE id = ?")
      .bind(first.rider.id)
      .run();
    unwrap(await coordinator(env).maintenance());
    const s = await db()
      .prepare('SELECT status FROM delivery_offers WHERE id = ?')
      .bind(first.offer.offer_id)
      .first<{ status: string }>();
    expect(s!.status).not.toBe('PENDING');
    const other = a.riders.find((r) => r.id !== first.rider.id)!;
    await waitForOffer(other, o.id);
  });

  it('riders can only act on their own offers and location', async () => {
    await parkAllRiders();
    const a = await actors({ riders: 2, restaurants: 1, customers: 1 });
    const [r1, r2] = a.riders;
    expect(
      (await call('POST', `/api/riders/${r2!.id}/location`, { token: r1!.token, body: { lat: 28.6, lng: 77.2 } }))
        .status,
    ).toBe(403);
    expect((await call('GET', `/api/riders/${r2!.id}/offers`, { token: r1!.token })).status).toBe(403);
    const bad = await call('POST', `/api/riders/${r1!.id}/location`, {
      token: r1!.token,
      body: { lat: 200, lng: 77.2 },
    });
    expect(bad.status).toBe(400);
  });
});

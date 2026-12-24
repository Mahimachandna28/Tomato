import { env } from 'cloudflare:workers';
import { runInDurableObject } from 'cloudflare:test';
import { afterEach, describe, expect, it } from 'vitest';
import { COORDINATOR_NAME, type DispatchCoordinator } from '../src/dispatch/coordinator';
import { actors, call, db, parkAllRiders, readyOrder, waitFor, waitForOffer } from './helpers';

/**
 * When the dispatch queue refuses messages (for example the Queues free-tier
 * daily write limit), the coordinator dispatches directly under the same
 * order lock, so READY orders still reach riders. Runs against the real
 * Durable Object with its queue binding replaced by one that throws.
 */
const stub = () => env.COORDINATOR.get(env.COORDINATOR.idFromName(COORDINATOR_NAME), { locationHint: 'enam' });
let sends = 0;
async function breakQueue(): Promise<void> {
  sends = 0;
  await runInDurableObject(stub(), (raw: unknown) => {
    const instance = raw as DispatchCoordinator;
    const real = (instance as unknown as { env: typeof env }).env;
    (instance as unknown as { env: typeof env }).env = {
      ...real,
      DISPATCH_QUEUE: {
        send: async () => {
          sends++;
          throw new Error('You have exceeded the daily write operations limit in Queues free tier (10253)');
        },
      } as unknown as typeof env.DISPATCH_QUEUE,
    };
    instance.queueDownUntil = 0;
  });
}
afterEach(async () => {
  await runInDurableObject(stub(), (raw: unknown) => {
    const instance = raw as DispatchCoordinator;
    (instance as unknown as { env: typeof env }).env = env;
    instance.queueDownUntil = 0;
  });
});

describe('dispatch when the queue is unavailable', () => {
  it('a READY order is offered directly; after the first failure the queue is bypassed', async () => {
    await parkAllRiders();
    const a = await actors({ riders: 1, restaurants: 1, customers: 2 });
    await breakQueue();
    const o1 = await readyOrder(a);
    const offer = await waitForOffer(a.riders[0]!, o1.id);
    expect(offer.order_id).toBe(o1.id);
    expect(sends).toBe(1);

    // accept and finish works as usual
    const acc = await call('POST', `/api/riders/${a.riders[0]!.id}/offers/${offer.offer_id}/accept`, {
      token: a.riders[0]!.token,
    });
    expect(acc.status).toBe(200);

    // a second order inside the bypass window: no further send attempts, still dispatched
    const o2 = await readyOrder(a, 0, 1);
    await waitForOffer(a.riders[0]!, o2.id);
    expect(sends).toBe(1);
  });

  it('concurrent READY orders under the fallback: no double assignment, capacity never exceeded', async () => {
    await parkAllRiders();
    const a = await actors({ riders: 2, restaurants: 1, customers: 4, rider_capacity: 1 });
    await breakQueue();
    const orders = await Promise.all([0, 1, 2, 3].map((i) => readyOrder(a, 0, i)));
    const ids = orders.map((o) => o.id);
    const marks = ids.map(() => '?').join(',');
    // every order gets a live offer (offers are not reservations; accept enforces capacity, as on the queue path)
    const pending = await waitFor(async () => {
      const rows = (
        await db()
          .prepare(
            `SELECT id, order_id, rider_id FROM delivery_offers WHERE status = 'PENDING' AND order_id IN (${marks})`,
          )
          .bind(...ids)
          .all<{ id: string; order_id: string; rider_id: string }>()
      ).results;
      return rows.length >= 2 ? rows : null;
    });
    expect(new Set(pending.map((r) => r.order_id)).size).toBe(pending.length); // one live offer per order
    // riders accept everything they were offered, all at once
    const tokens = new Map(a.riders.map((r) => [r.id, r.token]));
    const results = await Promise.all(
      pending.map((p) =>
        call('POST', `/api/riders/${p.rider_id}/offers/${p.id}/accept`, { token: tokens.get(p.rider_id)! }),
      ),
    );
    for (const r of a.riders) {
      const mine = pending.map((p, i) => [p, results[i]!] as const).filter(([p]) => p.rider_id === r.id);
      if (mine.length) expect(mine.filter(([, res]) => res.status === 200)).toHaveLength(1);
    }
    const rows = (
      await db()
        .prepare(`SELECT id, assigned_rider_id FROM orders WHERE id IN (${marks})`)
        .bind(...ids)
        .all<{ id: string; assigned_rider_id: string | null }>()
    ).results;
    const assigned = rows.filter((r) => r.assigned_rider_id);
    expect(new Set(assigned.map((r) => r.assigned_rider_id)).size).toBe(assigned.length);
    const caps = (
      await db()
        .prepare(`SELECT active_count, capacity FROM riders WHERE id IN (?, ?)`)
        .bind(a.riders[0]!.id, a.riders[1]!.id)
        .all<{ active_count: number; capacity: number }>()
    ).results;
    for (const c of caps) expect(c.active_count).toBeLessThanOrEqual(c.capacity);
  });

  it('cron recovery dispatches a stuck READY order directly while the queue is down', async () => {
    await parkAllRiders();
    const a = await actors({ riders: 1, restaurants: 1, customers: 1 });
    const rider = a.riders[0]!;
    // rider goes offline-far first so the initial dispatch finds no one
    await call('POST', `/api/riders/${rider.id}/location`, { token: rider.token, body: { lat: 10, lng: 10 } });
    await breakQueue();
    const o = await readyOrder(a);
    await call('POST', `/api/riders/${rider.id}/location`, {
      token: rider.token,
      body: { lat: 28.6315, lng: 77.2167 },
    });
    // age the READY time past the recovery threshold, then run the cron sweep
    await db().prepare('UPDATE orders SET ready_at = ready_at - 60000 WHERE id = ?').bind(o.id).run();
    await stub().maintenance();
    const offer = await waitForOffer(rider, o.id);
    expect(offer.order_id).toBe(o.id);
  });
});

describe('dispatch when the queue is unavailable: retries', () => {
  it('no rider at READY: the direct fallback retries with backoff and offers once a rider comes online', async () => {
    await parkAllRiders();
    const a = await actors({ riders: 1, restaurants: 1, customers: 1 });
    const rider = a.riders[0]!;
    await call('POST', `/api/riders/${rider.id}/location`, { token: rider.token, body: { lat: 10, lng: 10 } });
    await breakQueue();
    const o = await readyOrder(a);
    // the first direct attempt finds nobody; the rider comes back within the backoff window
    await new Promise((r) => setTimeout(r, 500));
    await call('POST', `/api/riders/${rider.id}/location`, {
      token: rider.token,
      body: { lat: 28.6315, lng: 77.2167 },
    });
    const offer = await waitForOffer(rider, o.id, 12_000);
    expect(offer.order_id).toBe(o.id);
  });
});

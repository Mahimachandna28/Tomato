import { env } from 'cloudflare:workers';
import { describe, expect, it } from 'vitest';
import { expireAndRequeue, goOffline, maintain, type OpsCtx } from '../src/dispatch/operations';
import { loadConfig, type DispatchJob } from '../src/env';
import { actors, db, parkAllRiders, readyOrder, waitFor, waitForOffer, type Actors } from './helpers';

/**
 * Dispatch runs only in the queue consumer. The offer-expiry alarm, the cron
 * sweep and a rider going offline (an HTTP request) only queue jobs. Each test
 * keeps a second free rider next to the restaurant, so an inline dispatch
 * would create a new PENDING offer at once; the queue here is a spy that
 * sends nothing.
 */
type Job = Omit<DispatchJob, 'job_id' | 'attempt'> & { attempt?: number };

function spyOps(): { ops: OpsCtx; jobs: Job[] } {
  const jobs: Job[] = [];
  const ops: OpsCtx = {
    db: env.DB,
    conf: loadConfig(env),
    enqueue: async (job) => {
      jobs.push(job);
    },
  };
  return { ops, jobs };
}

const pendingFor = (orderId: string) =>
  db()
    .prepare("SELECT count(*) AS n FROM delivery_offers WHERE order_id = ? AND status = 'PENDING'")
    .bind(orderId)
    .first<{ n: number }>()
    .then((r) => r!.n);

/** A READY order whose first offer went (through the real queue) to one of two free riders. */
async function offeredOrder(): Promise<{ a: Actors; orderId: string; offered: string; other: string }> {
  await parkAllRiders();
  const a = await actors({ riders: 2, restaurants: 1, customers: 1 });
  const o = await readyOrder(a);
  const first = await waitFor(async () => {
    const row = await db()
      .prepare("SELECT rider_id FROM delivery_offers WHERE order_id = ? AND status = 'PENDING'")
      .bind(o.id)
      .first<{ rider_id: string }>();
    return row?.rider_id;
  });
  const other = a.riders.find((r) => r.id !== first)!.id;
  return { a, orderId: o.id, offered: first, other };
}

describe('dispatch only in the queue consumer', () => {
  it('a rider going offline queues the order instead of dispatching inside the request', async () => {
    const { orderId, offered } = await offeredOrder();
    const { ops, jobs } = spyOps();
    const r = await goOffline(ops, offered);
    expect(r).toEqual({ status: 'OFFLINE', offers_cancelled: 1 });
    expect(await pendingFor(orderId)).toBe(0); // no inline offer to the other free rider
    expect(jobs).toEqual([{ order_id: orderId, trigger: 'rider_offline' }]);
  });

  it('the offer-expiry alarm expires the offer and queues the order for the next rider', async () => {
    const { orderId } = await offeredOrder();
    await db()
      .prepare(
        "UPDATE delivery_offers SET expires_at = CAST(unixepoch('subsec')*1000 AS INTEGER) - 1 WHERE order_id = ? AND status = 'PENDING'",
      )
      .bind(orderId)
      .run();
    const { ops, jobs } = spyOps();
    expect(await expireAndRequeue(ops)).toContain(orderId);
    expect(await pendingFor(orderId)).toBe(0);
    expect(jobs).toContainEqual({ order_id: orderId, trigger: 'offer_expired' });
  });

  it('the cron sweep queues orders of offline riders and stuck READY orders without dispatching', async () => {
    const { orderId, offered } = await offeredOrder();
    await db()
      .prepare("UPDATE riders SET last_seen_at = CAST(unixepoch('subsec')*1000 AS INTEGER) - 61000 WHERE id = ?")
      .bind(offered)
      .run();
    const { ops, jobs } = spyOps();
    const summary = await maintain(ops);
    expect(summary.riders_offline).toBeGreaterThanOrEqual(1);
    expect(summary.requeued).toContain(orderId);
    expect(await pendingFor(orderId)).toBe(0);
    expect(jobs).toContainEqual({ order_id: orderId, trigger: 'rider_offline' });

    // A READY order with no live offer for > 10 s is recovered through the queue too.
    await db()
      .prepare("UPDATE orders SET ready_at = CAST(unixepoch('subsec')*1000 AS INTEGER) - 20000 WHERE id = ?")
      .bind(orderId)
      .run();
    const again = spyOps();
    await maintain(again.ops);
    expect(await pendingFor(orderId)).toBe(0);
    expect(again.jobs).toContainEqual({ order_id: orderId, trigger: 'recovery' });
  });

  it('the queued job does the dispatch: the other free rider then gets the offer', async () => {
    const { a, orderId, offered, other } = await offeredOrder();
    const res = await (
      await import('./helpers')
    ).call('POST', `/api/riders/${offered}/availability`, {
      token: a.riders.find((r) => r.id === offered)!.token,
      body: { online: false },
    });
    expect(res.status).toBe(200);
    await waitForOffer(
      a.riders.find((r) => r.id === other)!,
      orderId,
    );
  });
});

describe('nearest rider in a crowded area', () => {
  it('more free riders than the candidate limit: the nearest one still gets the offer', async () => {
    await parkAllRiders();
    const a = await actors({ riders: 205, restaurants: 1, customers: 1 });
    const pickup = (await db()
      .prepare('SELECT lat, lng FROM restaurants WHERE id = ?')
      .bind(a.restaurants[0]!.id)
      .first<{ lat: number; lng: number }>())!;
    const ids = a.riders.map((r) => r.id);
    const nearest = ids[ids.length - 1]!; // created last
    // Everyone online ~1.1 km north of the restaurant; the last-created rider ~55 m away.
    await db()
      .prepare(
        `UPDATE riders SET status = 'ONLINE', active_count = 0, last_seen_at = CAST(unixepoch('subsec')*1000 AS INTEGER),
                last_lat = ?, last_lng = ? WHERE id IN (SELECT value FROM json_each(?))`,
      )
      .bind(pickup.lat + 0.01, pickup.lng, JSON.stringify(ids))
      .run();
    await db()
      .prepare('UPDATE riders SET last_lat = ?, last_lng = ? WHERE id = ?')
      .bind(pickup.lat + 0.0005, pickup.lng, nearest)
      .run();
    const o = await readyOrder(a);
    const offered = await waitFor(async () => {
      const row = await db()
        .prepare("SELECT rider_id FROM delivery_offers WHERE order_id = ? AND status = 'PENDING'")
        .bind(o.id)
        .first<{ rider_id: string }>();
      return row?.rider_id;
    });
    expect(offered).toBe(nearest);
  });
});

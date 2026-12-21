import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import type { Express } from 'express';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createApp } from '../../src/app';
import { env } from '../../src/config/env';
import { prisma } from '../../src/database/prisma';
import { closeQueues } from '../../src/queues/queues';
import { startWorkers, type RunningWorkers } from '../../src/workers';
import { resetState } from '../helpers/db';
import { DELHI } from '../helpers/factories';
import { placeOrder, setStatus } from '../helpers/orders';
import { payOrder } from '../helpers/payments';
import { acceptOffer, listOffers } from '../helpers/offers';
import { ping } from '../helpers/location';

/** Runs fn over items with at most `limit` in flight. */
async function pool<T, R>(items: T[], limit: number, fn: (item: T, i: number) => Promise<R>): Promise<R[]> {
  const out: R[] = new Array(items.length);
  let next = 0;
  await Promise.all(
    Array.from({ length: Math.min(limit, items.length) }, async () => {
      while (next < items.length) {
        const i = next++;
        out[i] = await fn(items[i]!, i);
      }
    }),
  );
  return out;
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** Invariants that must hold at every instant, checked straight in PostgreSQL. */
async function assertInvariants() {
  const [overCap] = await prisma.$queryRaw<{ n: bigint }[]>`
    SELECT count(*)::bigint AS n FROM riders WHERE active_count > capacity OR active_count < 0`;
  expect(Number(overCap!.n)).toBe(0);
  const mismatch = await prisma.$queryRaw<{ id: string }[]>`
    SELECT r.id FROM riders r
    LEFT JOIN rider_assignments a ON a.rider_id = r.id AND a.status = 'ACTIVE'
    GROUP BY r.id, r.active_count HAVING r.active_count <> count(a.id)`;
  expect(mismatch).toEqual([]);
  const doubleAssigned = await prisma.$queryRaw<{ order_id: string }[]>`
    SELECT order_id FROM rider_assignments WHERE status IN ('ACTIVE','COMPLETED')
    GROUP BY order_id HAVING count(*) > 1`;
  expect(doubleAssigned).toEqual([]);
  const doublePending = await prisma.$queryRaw<{ order_id: string }[]>`
    SELECT order_id FROM delivery_offers WHERE status = 'PENDING' GROUP BY order_id HAVING count(*) > 1`;
  expect(doublePending).toEqual([]);
  const wrongRider = await prisma.$queryRaw<{ id: string }[]>`
    SELECT o.id FROM orders o JOIN rider_assignments a ON a.order_id = o.id AND a.status = 'ACTIVE'
    WHERE o.assigned_rider_id IS DISTINCT FROM a.rider_id`;
  expect(wrongRider).toEqual([]);
}

describe('concurrency: 100 riders and 300 orders through the real API and workers', () => {
  let server: Server;
  let api: Express;
  let running: RunningWorkers;
  const savedTtl = env.OFFER_TTL_SECONDS;

  beforeAll(async () => {
    await closeQueues();
    await resetState();
    // Short offers so ignored offers expire and are re-dispatched within the test.
    env.OFFER_TTL_SECONDS = 2;
    server = createApp().listen(0);
    await new Promise((r) => server.once('listening', r));
    api = server as unknown as Express; // supertest reuses the listening server
    running = await startWorkers({ outboxPollMs: 200, maintenanceEveryMs: 1000 });
  });

  afterAll(async () => {
    env.OFFER_TTL_SECONDS = savedTtl;
    await running?.close();
    await new Promise((r) => server.close(r));
  });

  it('delivers every order with no double assignment and no capacity violation', { timeout: 240_000 }, async () => {
    expect((server.address() as AddressInfo).port).toBeGreaterThan(0);
    const RIDERS = 100;
    const ORDERS = 300;
    const actors = await request(api)
      .post('/api/eval/actors')
      .send({ riders: RIDERS, restaurants: 10, customers: 60, near: DELHI, rider_capacity: 2 });
    expect(actors.status).toBe(201);
    const riders: { id: string; token: string; capacity: number }[] = actors.body.riders;
    const restaurants: { id: string; token: string }[] = actors.body.restaurants;
    const customers: { id: string; token: string }[] = actors.body.customers;
    const restaurantToken = new Map(restaurants.map((r) => [r.id, r.token]));

    // --- Riders: concurrently poll, accept every offer at once, then pick up and deliver.
    const riderOf = new Map(riders.map((r) => [r.id, r]));
    const carrying = new Map<string, { riderId: string; since: number }>();
    const stats = { accepted: new Set<string>(), acceptRefused: new Map<string, number>(), ignored: 0, delivered: 0 };
    // Every 10th rider never answers: their offers must expire and move on.
    const ignores = new Set(riders.filter((_, i) => i % 10 === 0).map((r) => r.id));
    let stop = false;
    let lastPing = Date.now();
    const riderLoop = (async () => {
      while (!stop) {
        const pingNow = Date.now() - lastPing > 10_000;
        if (pingNow) lastPing = Date.now();
        await pool(riders, 25, async (r) => {
          if (pingNow) await ping(api, r.id, r.token, DELHI.lat, DELHI.lng);
          const res = await listOffers(api, r.id, r.token);
          const offers: { offer_id: string; order_id: string }[] = res.body.offers ?? [];
          if (ignores.has(r.id)) {
            stats.ignored += offers.length;
            return;
          }
          // One rider accepting several offers simultaneously, each sent twice (client retry).
          await Promise.all(
            offers
              .flatMap((o) => [o, o])
              .map(async (o) => {
                const a = await acceptOffer(api, r.id, r.token, o.offer_id);
                if (a.status === 200) {
                  expect(a.body.rider_id ?? r.id).toBe(r.id);
                  if (!stats.accepted.has(o.order_id)) carrying.set(o.order_id, { riderId: r.id, since: Date.now() });
                  stats.accepted.add(o.order_id);
                } else {
                  const code = a.body.error?.code ?? String(a.status);
                  stats.acceptRefused.set(code, (stats.acceptRefused.get(code) ?? 0) + 1);
                }
              }),
          );
        });
        // Deliver orders that have been carried for a moment (frees capacity for the backlog).
        const due = [...carrying.entries()].filter(([, c]) => Date.now() - c.since > 300);
        await pool(due, 20, async ([orderId, c]) => {
          const rider = riderOf.get(c.riderId)!;
          const p = await setStatus(api, rider.token, orderId, 'PICKED_UP');
          expect(p.status).toBe(200);
          const d = await setStatus(api, rider.token, orderId, 'DELIVERED');
          expect(d.status).toBe(200);
          carrying.delete(orderId);
          stats.delivered++;
        });
        await assertInvariants();
        await sleep(100);
      }
    })();

    // --- Customers place, the payment provider pays, restaurants accept and mark READY.
    const started = Date.now();
    const orderIds = await pool(
      Array.from({ length: ORDERS }, (_, i) => i),
      30,
      async (i) => {
        const customer = customers[i % customers.length]!;
        const restaurant = restaurants[i % restaurants.length]!;
        const created = await placeOrder(api, customer.token, restaurant.id, { total: 300 + (i % 7) * 10 });
        expect(created.status).toBe(201);
        const id: string = created.body.id;
        await payOrder(api, id, created.body.total);
        const token = restaurantToken.get(restaurant.id)!;
        expect((await setStatus(api, token, id, 'ACCEPTED')).status).toBe(200);
        expect((await setStatus(api, token, id, 'READY')).status).toBe(200);
        return id;
      },
    );
    expect(new Set(orderIds).size).toBe(ORDERS);

    const deadline = Date.now() + 200_000;
    while (Date.now() < deadline) {
      const delivered = await prisma.order.count({ where: { status: 'DELIVERED' } });
      if (delivered === ORDERS) break;
      await sleep(250);
    }
    stop = true;
    await riderLoop;
    const elapsed = (Date.now() - started) / 1000;

    // --- Final state.
    await assertInvariants();
    expect(await prisma.order.count({ where: { status: 'DELIVERED' } })).toBe(ORDERS);
    expect(await prisma.order.count({ where: { paymentStatus: { not: 'SUCCEEDED' } } })).toBe(0);
    expect(await prisma.riderAssignment.count({ where: { status: 'COMPLETED' } })).toBe(ORDERS);
    expect(await prisma.riderAssignment.count({ where: { status: 'ACTIVE' } })).toBe(0);
    expect(await prisma.rider.aggregate({ _sum: { activeCount: true } })).toEqual({ _sum: { activeCount: 0 } });
    expect(stats.accepted.size).toBe(ORDERS);
    expect(stats.ignored).toBeGreaterThan(0);
    // Ignored offers expired; none of the ignoring riders ever carried an order.
    expect(await prisma.deliveryOffer.count({ where: { status: 'EXPIRED' } })).toBeGreaterThan(0);
    expect(await prisma.riderAssignment.count({ where: { riderId: { in: [...ignores] } } })).toBe(0);
    expect(stats.delivered).toBe(ORDERS);
    // Every accepted offer belongs to the rider that delivered it.
    const mismatched = await prisma.$queryRaw<{ id: string }[]>`
      SELECT o.id FROM orders o JOIN rider_assignments a ON a.order_id = o.id
      WHERE a.status = 'COMPLETED' AND o.assigned_rider_id <> a.rider_id`;
    expect(mismatched).toEqual([]);
    // Every order's history is a legal forward path.
    const paths = await prisma.$queryRaw<{ path: string; n: bigint }[]>`
      SELECT string_agg(to_status::text, '>' ORDER BY id) AS path, count(*) OVER () AS n
      FROM order_events WHERE to_status IS NOT NULL GROUP BY order_id`;
    expect(new Set(paths.map((p) => p.path))).toEqual(new Set(['PLACED>ACCEPTED>READY>PICKED_UP>DELIVERED']));

    const offerStats = await prisma.deliveryOffer.groupBy({ by: ['status'], _count: { _all: true } });
    process.stdout.write(
      `[load] summary ${JSON.stringify({
        riders: RIDERS,
        orders: ORDERS,
        seconds: elapsed.toFixed(1),
        offers: Object.fromEntries(offerStats.map((o) => [o.status, o._count._all])),
        acceptRefused: Object.fromEntries(stats.acceptRefused),
        ignoredOffers: stats.ignored,
      })}\n`,
    );
  });
});

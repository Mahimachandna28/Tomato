import { env } from 'cloudflare:workers';
import { describe, expect, it } from 'vitest';
import { dispatchOrder, maintain, type OpsCtx } from '../src/dispatch/operations';
import { coordinator } from '../src/dispatch/coordinator';
import { loadConfig, type DispatchJob } from '../src/env';
import { actors, call, db, NEAR, parkAllRiders, place, readyOrder, sleep, type Actors } from './helpers';

/**
 * Abandoned evaluator orders stop being re-dispatched after EVAL_DISPATCH_EXPIRY_HOURS (default 3):
 * no cron recovery, no retry after an offer expires or a rider goes offline. Real orders keep every
 * retry, the order rows are never changed, and the realms stay isolated either way.
 */
type Job = Omit<DispatchJob, 'job_id' | 'attempt'> & { attempt?: number };

function spyOps(overrides: Partial<OpsCtx['conf']> = {}): { ops: OpsCtx; jobs: Job[] } {
  const jobs: Job[] = [];
  return {
    ops: { db: env.DB, conf: { ...loadConfig(env), ...overrides }, enqueue: async (job) => void jobs.push(job) },
    jobs,
  };
}

async function makeReal(a: Actors) {
  await db().batch([
    ...a.riders.map((r) => db().prepare('UPDATE riders SET is_eval = 0 WHERE id = ?').bind(r.id)),
    ...a.restaurants.map((r) => db().prepare('UPDATE restaurants SET is_eval = 0 WHERE id = ?').bind(r.id)),
    ...a.customers.map((c) => db().prepare('UPDATE customers SET is_eval = 0 WHERE id = ?').bind(c.id)),
  ]);
}

const HOUR = 3_600_000;
const unwrapOk = (r: { ok: boolean }) => expect(r.ok).toBe(true);
const offline = (riderId: string) =>
  db().prepare("UPDATE riders SET status = 'OFFLINE', last_seen_at = 0 WHERE id = ?").bind(riderId).run();
const ageReady = (orderId: string, ms: number) =>
  db()
    .prepare("UPDATE orders SET ready_at = CAST(unixepoch('subsec')*1000 AS INTEGER) - ? WHERE id = ?")
    .bind(ms, orderId)
    .run();
const pendingFor = (orderId: string) =>
  db()
    .prepare("SELECT count(*) AS n FROM delivery_offers WHERE order_id = ? AND status = 'PENDING'")
    .bind(orderId)
    .first<{ n: number }>()
    .then((r) => r!.n);
const orderRow = (orderId: string) =>
  db()
    .prepare(
      'SELECT status, dispatch_status, assigned_rider_id, payment_status, total, updated_at, cancelled_at FROM orders WHERE id = ?',
    )
    .bind(orderId)
    .first();

/**
 * A READY order of the given realm that waited `ageMs` with no rider (its own rider was offline),
 * plus a rider of `riderRealm` now online at the restaurant.
 */
async function waitingOrder(orderRealm: 'eval' | 'real', ageMs: number, riderRealm: 'eval' | 'real' = orderRealm) {
  await parkAllRiders();
  const shop = await actors({ riders: 0, restaurants: 1, customers: 1 });
  if (orderRealm === 'real') await makeReal(shop);
  const order = await readyOrder(shop);
  await sleep(300); // the order_ready job finds no rider and settles on NO_RIDER
  await ageReady(order.id, ageMs);
  const crew = await actors({ riders: 1, restaurants: 0, customers: 0 });
  if (riderRealm === 'real') await makeReal(crew);
  const rider = crew.riders[0]!;
  await place(rider.id, rider.token, NEAR.lat, NEAR.lng);
  return { order, rider };
}

describe('evaluator dispatch expiry', () => {
  it('a stale evaluator order is not recovered by the cron sweep and not dispatched; its row is untouched', async () => {
    const { order } = await waitingOrder('eval', 4 * HOUR);
    const before = await orderRow(order.id);
    const { ops, jobs } = spyOps();
    const summary = await maintain(ops);
    expect(summary.requeued).not.toContain(order.id);
    expect(jobs.map((j) => j.order_id)).not.toContain(order.id);
    expect(await dispatchOrder(ops, order.id)).toEqual({ kind: 'eval_expired' });
    expect(await pendingFor(order.id)).toBe(0);
    expect(await orderRow(order.id)).toEqual(before);
  });

  it('an evaluator order younger than the cutoff is still recovered and offered to an evaluator rider', async () => {
    const { order, rider } = await waitingOrder('eval', 2 * HOUR);
    const { ops, jobs } = spyOps();
    await maintain(ops);
    expect(jobs).toContainEqual({ order_id: order.id, trigger: 'recovery' });
    const r = await dispatchOrder(ops, order.id);
    expect(r).toMatchObject({ kind: 'offered', riderId: rider.id });
  });

  it('a real order waiting far longer than the cutoff keeps cron recovery and is offered to a real rider', async () => {
    const { order, rider } = await waitingOrder('real', 30 * HOUR);
    const { ops, jobs } = spyOps();
    await maintain(ops);
    expect(jobs).toContainEqual({ order_id: order.id, trigger: 'recovery' });
    expect(await dispatchOrder(ops, order.id)).toMatchObject({ kind: 'offered', riderId: rider.id });
  });

  it('a real order keeps the queue retry schedule while no rider exists, and is offered once one comes online', async () => {
    await parkAllRiders();
    const shop = await actors({ riders: 0, restaurants: 1, customers: 1 });
    await makeReal(shop);
    const order = await readyOrder(shop);
    await ageReady(order.id, 30 * HOUR);
    const { ops } = spyOps();
    expect(await dispatchOrder(ops, order.id)).toEqual({ kind: 'no_candidates' }); // retried, not expired
    const crew = await actors({ riders: 1, restaurants: 0, customers: 0 });
    await makeReal(crew);
    await place(crew.riders[0]!.id, crew.riders[0]!.token, NEAR.lat, NEAR.lng);
    expect(await dispatchOrder(ops, order.id)).toMatchObject({ kind: 'offered', riderId: crew.riders[0]!.id });
  });

  it('EVAL_DISPATCH_EXPIRY_HOURS=0 turns the cutoff off', async () => {
    const { order, rider } = await waitingOrder('eval', 30 * HOUR);
    const { ops, jobs } = spyOps({ evalDispatchExpiryHours: 0 });
    await maintain(ops);
    expect(jobs).toContainEqual({ order_id: order.id, trigger: 'recovery' });
    expect(await dispatchOrder(ops, order.id)).toMatchObject({ kind: 'offered', riderId: rider.id });
  });

  it('the cutoff follows EVAL_DISPATCH_EXPIRY_HOURS', async () => {
    const { order } = await waitingOrder('eval', 2 * HOUR);
    const { ops } = spyOps({ evalDispatchExpiryHours: 1 });
    expect(await dispatchOrder(ops, order.id)).toEqual({ kind: 'eval_expired' });
  });

  it('a live offer made before the cutoff can still be accepted after it', async () => {
    const { order, rider } = await waitingOrder('eval', 0);
    const { ops } = spyOps();
    const offer = await dispatchOrder(ops, order.id);
    expect(offer.kind).toBe('offered');
    await ageReady(order.id, 4 * HOUR);
    const r = await call('POST', `/api/riders/${rider.id}/offers/${(offer as { offerId: string }).offerId}/accept`, {
      token: rider.token,
      body: {},
    });
    expect(r.status, JSON.stringify(r.body)).toBe(200);
  });

  it('end to end: when a stale evaluator offer expires, the real cron and queue do not offer the order again', async () => {
    const { order } = await waitingOrder('eval', 0);
    const first = await dispatchOrder(spyOps().ops, order.id);
    expect(first.kind).toBe('offered');
    // a second, free evaluator rider is waiting right there
    const spare = (await actors({ riders: 1, restaurants: 0, customers: 0 })).riders[0]!;
    await place(spare.id, spare.token, NEAR.lat, NEAR.lng);
    await ageReady(order.id, 4 * HOUR);
    await db()
      .prepare(
        "UPDATE delivery_offers SET expires_at = CAST(unixepoch('subsec')*1000 AS INTEGER) - 1 WHERE order_id = ? AND status = 'PENDING'",
      )
      .bind(order.id)
      .run();
    unwrapOk(await coordinator(env).maintenance()); // expires the offer and queues offer_expired
    await sleep(1500); // the real queue consumer runs the job
    expect(await pendingFor(order.id)).toBe(0);
    const offers = await db()
      .prepare('SELECT count(*) AS n FROM delivery_offers WHERE order_id = ?')
      .bind(order.id)
      .first<{ n: number }>();
    expect(offers!.n).toBe(1);
  });
});

describe('cross-realm isolation holds with the expiry in place', () => {
  it('a stale real order is never offered to an evaluator rider', async () => {
    const { order } = await waitingOrder('real', 4 * HOUR, 'eval');
    const { ops, jobs } = spyOps();
    await maintain(ops);
    expect(jobs).toContainEqual({ order_id: order.id, trigger: 'recovery' });
    expect(await dispatchOrder(ops, order.id)).toEqual({ kind: 'no_candidates' });
  });

  it('an evaluator order is never offered to a real rider, with or without the cutoff', async () => {
    const fresh = await waitingOrder('eval', 0, 'real');
    expect(await dispatchOrder(spyOps().ops, fresh.order.id)).toEqual({ kind: 'no_candidates' });
    const stale = await waitingOrder('eval', 4 * HOUR, 'real');
    expect(await dispatchOrder(spyOps().ops, stale.order.id)).toEqual({ kind: 'eval_expired' });
    expect(await dispatchOrder(spyOps({ evalDispatchExpiryHours: 0 }).ops, stale.order.id)).toEqual({
      kind: 'no_candidates',
    });
  });
});

describe('cron housekeeping reads only what it deletes', () => {
  it('the processed_messages cleanup uses the created_at index instead of scanning the table', async () => {
    const plan = await db()
      .prepare(
        "EXPLAIN QUERY PLAN DELETE FROM processed_messages WHERE created_at < CAST(unixepoch('subsec') * 1000 AS INTEGER) - 86400000",
      )
      .all<{ detail: string }>();
    const detail = plan.results.map((r) => r.detail).join(' | ');
    expect(detail).toContain('idx_processed_messages_created_at');
    expect(detail).not.toMatch(/^SCAN processed_messages$/m);
  });
});

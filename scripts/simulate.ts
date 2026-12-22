/**
 * Tomato Live load simulation against a RUNNING API + worker (real HTTP).
 *
 *   EVAL_MODE=true must be set on the API. Then:
 *   npm run simulate -- --orders 200 --riders 100
 *
 * Env / flags:
 *   BASE_URL (http://localhost:3000)   --orders N (200)   --riders N (100)
 *   --restaurants N (10) --customers N (50) --capacity N (2) --timeout SECONDS (240)
 *   PAYMENT_WEBHOOK_SECRET (signs webhooks; must match the API)   EVAL_API_KEY (optional)
 *
 * What it does: creates actors via POST /api/eval/actors, then customers place
 * orders (Idempotency-Key, ~5% retried with the same key), the payment provider
 * pays via signed webhooks (~10% delivered twice), restaurants accept and mark
 * READY, and 100 riders move on a map, ping GPS every second, poll and accept
 * offers (~5% rejected), drive to the restaurant, pick up and deliver.
 * Prints a summary and exits non-zero if any invariant is violated.
 */
import { createHmac, randomUUID } from 'node:crypto';

// ------------------------------------------------------------------ config
const args = new Map<string, string>();
for (let i = 2; i < process.argv.length; i += 2) {
  const k = process.argv[i];
  const v = process.argv[i + 1];
  if (k?.startsWith('--') && v !== undefined) args.set(k.slice(2), v);
}
const num = (k: string, d: number) => Number(args.get(k) ?? process.env[`SIM_${k.toUpperCase()}`] ?? d);
const BASE = (process.env.BASE_URL ?? 'http://localhost:3000').replace(/\/$/, '');
const ORDERS = num('orders', 200);
const RIDERS = num('riders', 100);
const RESTAURANTS = num('restaurants', 10);
const CUSTOMERS = num('customers', 50);
const CAPACITY = num('capacity', 2);
const TIMEOUT_S = num('timeout', 240);
const SECRET = process.env.PAYMENT_WEBHOOK_SECRET ?? 'whsec_aiopen_r2_test';
const CENTER = { lat: 28.6139, lng: 77.209 };
const TICK_MS = num('tick_ms', 1000); // rider movement / offer poll interval
const PING_MS = num('ping_ms', 1000); // rider GPS ping interval (the app pings every 5000)
const STEP_KM = 0.25; // rider movement per tick (sped-up clock)

// ------------------------------------------------------------------ http
const counters = { requests: 0, byStatus: new Map<string, number>(), errors: new Map<string, number>() };
const routeLatency = new Map<string, number[]>();
const bump = (m: Map<string, number>, k: string) => m.set(k, (m.get(k) ?? 0) + 1);

async function http(
  method: string,
  path: string,
  opts: { token?: string; body?: unknown; raw?: string; headers?: Record<string, string> } = {},
  // eslint-disable-next-line @typescript-eslint/no-explicit-any -- untyped JSON from the API under test
): Promise<{ status: number; body: any }> {
  const headers: Record<string, string> = { ...opts.headers };
  if (opts.token) headers.authorization = `Bearer ${opts.token}`;
  let body: string | undefined;
  if (opts.raw !== undefined) body = opts.raw;
  else if (opts.body !== undefined) body = JSON.stringify(opts.body);
  if (body !== undefined) headers['content-type'] = 'application/json';
  counters.requests++;
  const t0 = Date.now();
  const res = await fetch(BASE + path, { method, headers, body });
  const text = await res.text();
  const route = `${method} ${path.replace(/[0-9a-f]{8}-[0-9a-f-]{27}/g, ':id')}`;
  const arr = routeLatency.get(route) ?? [];
  arr.push(Date.now() - t0);
  routeLatency.set(route, arr);
  // eslint-disable-next-line @typescript-eslint/no-explicit-any -- untyped JSON from the API under test
  let json: any = null;
  try {
    json = text ? JSON.parse(text) : null;
  } catch {
    json = { raw: text };
  }
  bump(counters.byStatus, String(res.status));
  if (res.status >= 400) bump(counters.errors, `${res.status} ${json?.error?.code ?? 'UNKNOWN'}`);
  return { status: res.status, body: json };
}

function signedWebhook(orderId: string, amount: number, eventId = `evt_${randomUUID()}`) {
  const raw = JSON.stringify({ id: eventId, type: 'payment.succeeded', data: { order_id: orderId, amount } });
  const t = Math.floor(Date.now() / 1000);
  const v1 = createHmac('sha256', SECRET).update(`${t}.${raw}`).digest('hex');
  return { raw, signature: `t=${t},v1=${v1}`, eventId };
}

// ------------------------------------------------------------------ geo
type Pt = { lat: number; lng: number };
const R = 6371;
const rad = (d: number) => (d * Math.PI) / 180;
function km(a: Pt, b: Pt) {
  const dLat = rad(b.lat - a.lat);
  const dLng = rad(b.lng - a.lng);
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(rad(a.lat)) * Math.cos(rad(b.lat)) * Math.sin(dLng / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(h));
}
function stepToward(from: Pt, to: Pt, stepKm: number): Pt {
  const d = km(from, to);
  if (d <= stepKm) return { ...to };
  const f = stepKm / d;
  return { lat: from.lat + (to.lat - from.lat) * f, lng: from.lng + (to.lng - from.lng) * f };
}
function jitter(p: Pt, kmRadius: number): Pt {
  const r = kmRadius * Math.sqrt(Math.random());
  const t = Math.random() * 2 * Math.PI;
  return { lat: p.lat + (r * Math.cos(t)) / 111.32, lng: p.lng + (r * Math.sin(t)) / (111.32 * Math.cos(rad(p.lat))) };
}

const LATE_ACCEPT_RATE = num('late_accept_rate', 0.03);
const DUP_ACCEPT_RATE = num('dup_accept_rate', 0.1);
const lateStats = { attempted: 0, rejected410: 0, other: {} as Record<number, number> };
const dupAcceptStats = { bursts: 0 };
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const pct = (xs: number[], p: number) => {
  if (xs.length === 0) return null;
  const s = [...xs].sort((a, b) => a - b);
  return Number(s[Math.min(s.length - 1, Math.floor((p / 100) * s.length))]!.toFixed(2));
};

// ------------------------------------------------------------------ state
interface Restaurant {
  id: string;
  token: string;
  pos: Pt;
}
interface Customer {
  id: string;
  token: string;
}
interface Job {
  orderId: string;
  pickup: Pt;
  dropoff: Pt;
  picked: boolean;
}
interface Rider {
  id: string;
  token: string;
  pos: Pt;
  jobs: Job[];
  busy: boolean;
  lastPing?: number;
}
interface OrderTrack {
  id: string;
  customer: Customer;
  restaurant: Restaurant;
  total: number;
  dropoff: Pt;
  placedAt: number;
  paidAt?: number;
  readyAt?: number;
  assignedAt?: number;
  pickedAt?: number;
  deliveredAt?: number;
  riderId?: string;
  terminal?: 'DELIVERED' | 'CANCELLED';
}

const orders = new Map<string, OrderTrack>();
const offerStats = { seen: new Set<string>(), accepted: 0, rejected: 0, refused: new Map<string, number>() };
const webhookStats = { sent: 0, duplicates: 0, duplicateRejected: 0, failed: 0 };
const idemStats = { retries: 0, replayedSameOrder: 0, mismatched: 0 };
const violations: string[] = [];

async function main() {
  const startedAt = Date.now();
  console.log(`Tomato Live simulation -> ${BASE}: ${ORDERS} orders, ${RIDERS} riders (capacity ${CAPACITY})`);

  const health = await http('GET', '/health').catch(() => null);
  if (!health || health.status !== 200) throw new Error(`API not reachable at ${BASE}/health`);

  const evalHeaders: Record<string, string> = process.env.EVAL_API_KEY
    ? { 'x-eval-key': process.env.EVAL_API_KEY }
    : {};
  const actors = await http('POST', '/api/eval/actors', {
    headers: evalHeaders,
    body: { riders: RIDERS, restaurants: RESTAURANTS, customers: CUSTOMERS, near: CENTER, rider_capacity: CAPACITY },
  });
  if (actors.status !== 201) throw new Error(`eval actors failed: ${actors.status} ${JSON.stringify(actors.body)}`);

  // Restaurant coordinates are learned from the first order response for each restaurant.
  const restaurants: Restaurant[] = actors.body.restaurants.map((r: { id: string; token: string }) => ({
    ...r,
    pos: CENTER,
  }));
  const customers: Customer[] = actors.body.customers;
  const riders: Rider[] = actors.body.riders.map((r: { id: string; token: string }) => ({
    ...r,
    pos: jitter(CENTER, 1.5),
    jobs: [],
    busy: false,
  }));
  console.log(`actors ready in ${((Date.now() - startedAt) / 1000).toFixed(1)}s`);

  let done = false;

  // ---------------------------------------------------------------- riders
  const riderTick = async (r: Rider) => {
    // Move toward the current target and report GPS.
    const job = r.jobs[0];
    if (job) r.pos = stepToward(r.pos, job.picked ? job.dropoff : job.pickup, STEP_KM);
    else r.pos = stepToward(r.pos, jitter(CENTER, 1.5), STEP_KM / 4);
    if (!r.lastPing || Date.now() - r.lastPing >= PING_MS) {
      r.lastPing = Date.now();
      await http('POST', `/api/riders/${r.id}/location`, { token: r.token, body: r.pos });
    }

    // Arrived at the restaurant: pick up every job from it that is READY.
    for (const j of r.jobs) {
      if (!j.picked && km(r.pos, j.pickup) < 0.05) {
        const res = await http('POST', `/api/orders/${j.orderId}/status`, {
          token: r.token,
          body: { status: 'PICKED_UP' },
        });
        if (res.status === 200) {
          j.picked = true;
          const t = orders.get(j.orderId);
          if (t) t.pickedAt = Date.now();
        }
      }
    }
    // Arrived at the customer.
    for (const j of [...r.jobs]) {
      if (j.picked && km(r.pos, j.dropoff) < 0.05) {
        const res = await http('POST', `/api/orders/${j.orderId}/status`, {
          token: r.token,
          body: { status: 'DELIVERED' },
        });
        if (res.status === 200) {
          r.jobs.splice(r.jobs.indexOf(j), 1);
          const t = orders.get(j.orderId);
          if (t) {
            t.deliveredAt = Date.now();
            t.terminal = 'DELIVERED';
          }
        }
      }
    }

    // Offers.
    const res = await http('GET', `/api/riders/${r.id}/offers`, { token: r.token });
    for (const o of (res.body?.offers ?? []) as { offer_id: string; order_id: string; expires_in_ms: number }[]) {
      if (offerStats.seen.has(o.offer_id)) continue;
      offerStats.seen.add(o.offer_id);
      if (Math.random() < 0.05) {
        const rej = await http('POST', `/api/riders/${r.id}/offers/${o.offer_id}/reject`, { token: r.token, body: {} });
        if (rej.status === 200) offerStats.rejected++;
        continue;
      }
      // ~3% of riders answer too late: the offer must have expired (410).
      if (Math.random() < LATE_ACCEPT_RATE) {
        await sleep(Math.max(0, o.expires_in_ms) + 1500);
        const late = await http('POST', `/api/riders/${r.id}/offers/${o.offer_id}/accept`, { token: r.token });
        lateStats.attempted++;
        if (late.status === 410) lateStats.rejected410++;
        else {
          lateStats.other[late.status] = (lateStats.other[late.status] ?? 0) + 1;
          if (late.status === 200) violations.push(`late accept of offer ${o.offer_id} succeeded`);
        }
        continue;
      }
      // ~10% of accepts are sent three times at once (double tap / client retry).
      const copies = Math.random() < DUP_ACCEPT_RATE ? 3 : 1;
      const replies = await Promise.all(
        Array.from({ length: copies }, () =>
          http('POST', `/api/riders/${r.id}/offers/${o.offer_id}/accept`, { token: r.token }),
        ),
      );
      if (copies > 1) {
        dupAcceptStats.bursts++;
        const ids = new Set(replies.filter((x) => x.status === 200).map((x) => x.body.assignment_id));
        if (ids.size > 1) violations.push(`offer ${o.offer_id}: ${ids.size} assignments from concurrent accepts`);
      }
      const acc = replies.find((x) => x.status === 200) ?? replies[0]!;
      if (acc.status === 200) {
        offerStats.accepted++;
        const t = orders.get(o.order_id);
        if (t) {
          if (t.riderId && t.riderId !== r.id) violations.push(`order ${t.id} accepted by two riders`);
          t.riderId = r.id;
          t.assignedAt = Date.now();
          r.jobs.push({ orderId: o.order_id, pickup: t.restaurant.pos, dropoff: t.dropoff, picked: false });
        }
        if (r.jobs.length > CAPACITY) violations.push(`rider ${r.id} carries ${r.jobs.length} > capacity ${CAPACITY}`);
      } else {
        bump(offerStats.refused, acc.body?.error?.code ?? String(acc.status));
      }
    }
  };

  const riderLoops = riders.map(async (r, i) => {
    await sleep((i * TICK_MS) / riders.length); // spread ticks across the second
    while (!done) {
      if (!r.busy) {
        r.busy = true;
        await riderTick(r).catch((e) => bump(counters.errors, `rider_tick ${(e as Error).message}`));
        r.busy = false;
      }
      await sleep(TICK_MS);
    }
  });

  // ---------------------------------------------------------------- orders
  const placeOne = async (i: number) => {
    const customer = customers[i % customers.length]!;
    const restaurant = restaurants[i % restaurants.length]!;
    const total = 200 + Math.floor(Math.random() * 600);
    const dropoff = jitter(CENTER, 3);
    const key = randomUUID();
    const body = { restaurant_id: restaurant.id, total, delivery: dropoff };
    const placedAt = Date.now();
    const created = await http('POST', '/api/orders', {
      token: customer.token,
      body,
      headers: { 'idempotency-key': key },
    });
    if (created.status !== 201) return;
    const id: string = created.body.id;
    if (restaurant.pos === CENTER) {
      restaurant.pos = { lat: created.body.restaurant.lat, lng: created.body.restaurant.lng };
    }
    orders.set(id, { id, customer, restaurant, total, dropoff, placedAt });

    // A client retry with the same key must return the same order.
    if (Math.random() < 0.05) {
      idemStats.retries++;
      const again = await http('POST', '/api/orders', {
        token: customer.token,
        body,
        headers: { 'idempotency-key': key },
      });
      if (again.body?.id === id) idemStats.replayedSameOrder++;
      else {
        idemStats.mismatched++;
        violations.push(`idempotent retry for ${id} returned ${again.body?.id}`);
      }
    }

    // Payment provider (sometimes delivers the same event twice).
    const hook = signedWebhook(id, total);
    const pay = await http('POST', '/api/payments/webhook', {
      raw: hook.raw,
      headers: { 'x-signature': hook.signature },
    });
    webhookStats.sent++;
    if (pay.status !== 200) {
      webhookStats.failed++;
      return;
    }
    orders.get(id)!.paidAt = Date.now();
    if (Math.random() < 0.1) {
      webhookStats.duplicates++;
      const dup = await http('POST', '/api/payments/webhook', {
        raw: hook.raw,
        headers: { 'x-signature': hook.signature },
      });
      if (dup.status === 409) webhookStats.duplicateRejected++;
      else violations.push(`duplicate webhook for ${id} returned ${dup.status}`);
    }

    // Restaurant accepts, cooks briefly, marks READY.
    await sleep(200 + Math.random() * 800);
    const acc = await http('POST', `/api/orders/${id}/status`, {
      token: restaurant.token,
      body: { status: 'ACCEPTED' },
    });
    if (acc.status !== 200) return;
    await sleep(500 + Math.random() * 2000);
    const ready = await http('POST', `/api/orders/${id}/status`, {
      token: restaurant.token,
      body: { status: 'READY' },
    });
    if (ready.status === 200) orders.get(id)!.readyAt = Date.now();
  };

  // Arrival process: orders trickle in over ~20s, at most 25 in flight.
  let nextOrder = 0;
  const placers = Array.from({ length: 25 }, async () => {
    while (nextOrder < ORDERS) {
      const i = nextOrder++;
      await placeOne(i).catch((e) => bump(counters.errors, `place ${(e as Error).message}`));
      await sleep(Math.random() * 2000);
    }
  });
  await Promise.all(placers);
  console.log(
    `${orders.size} orders placed in ${((Date.now() - startedAt) / 1000).toFixed(1)}s; waiting for deliveries...`,
  );

  const deadline = startedAt + TIMEOUT_S * 1000;
  let lastLog = 0;
  while (Date.now() < deadline) {
    const delivered = [...orders.values()].filter((o) => o.terminal === 'DELIVERED').length;
    if (delivered === orders.size) break;
    if (Date.now() - lastLog > 5000) {
      lastLog = Date.now();
      console.log(`  delivered ${delivered}/${orders.size}`);
    }
    await sleep(500);
  }
  done = true;
  await Promise.all(riderLoops);

  // ---------------------------------------------------------- verification
  let verified = 0;
  const finalStatus = new Map<string, number>();
  for (const o of orders.values()) {
    const res = await http('GET', `/api/orders/${o.id}`, { token: o.customer.token });
    bump(finalStatus, res.body?.status ?? `HTTP ${res.status}`);
    if (res.status !== 200) continue;
    verified++;
    if (o.riderId && res.body.rider_id !== o.riderId)
      violations.push(`order ${o.id}: API rider ${res.body.rider_id} != accepting rider ${o.riderId}`);
    if (res.body.status === 'DELIVERED' && res.body.payment_status !== 'SUCCEEDED')
      violations.push(`order ${o.id} delivered without successful payment`);
    if (res.body.total !== o.total) violations.push(`order ${o.id} total ${res.body.total} != ${o.total}`);
  }
  for (const r of riders) {
    if (r.jobs.length > CAPACITY) violations.push(`rider ${r.id} ended with ${r.jobs.length} jobs`);
  }

  const all = [...orders.values()];
  const secs = (a?: number, b?: number) => (a && b ? (b - a) / 1000 : null);
  const series = (f: (o: OrderTrack) => number | null) => all.map(f).filter((x): x is number => x !== null);
  const readyToAssigned = series((o) => secs(o.readyAt, o.assignedAt));
  const readyToDelivered = series((o) => secs(o.readyAt, o.deliveredAt));
  const placedToDelivered = series((o) => secs(o.placedAt, o.deliveredAt));
  const elapsed = (Date.now() - startedAt) / 1000;
  const delivered = all.filter((o) => o.terminal === 'DELIVERED').length;

  const summary = {
    base_url: BASE,
    duration_s: Number(elapsed.toFixed(1)),
    actors: {
      riders: riders.length,
      restaurants: restaurants.length,
      customers: customers.length,
      rider_capacity: CAPACITY,
    },
    orders: {
      requested: ORDERS,
      created: all.length,
      delivered,
      not_delivered: all.length - delivered,
      final_status: Object.fromEntries(finalStatus),
      verified_via_api: verified,
      throughput_delivered_per_min: Number(((delivered / elapsed) * 60).toFixed(1)),
    },
    latency_s: {
      ready_to_assigned: {
        p50: pct(readyToAssigned, 50),
        p95: pct(readyToAssigned, 95),
        p99: pct(readyToAssigned, 99),
        max: pct(readyToAssigned, 100),
      },
      ready_to_delivered: { p50: pct(readyToDelivered, 50), p95: pct(readyToDelivered, 95) },
      placed_to_delivered: { p50: pct(placedToDelivered, 50), p95: pct(placedToDelivered, 95) },
    },
    offers: {
      seen: offerStats.seen.size,
      accepted: offerStats.accepted,
      rejected_by_rider: offerStats.rejected,
      accept_refused: Object.fromEntries(offerStats.refused),
      late_accepts_after_expiry: lateStats,
      concurrent_accept_bursts: dupAcceptStats.bursts,
    },
    payments: webhookStats,
    idempotency: idemStats,
    http: {
      requests: counters.requests,
      by_status: Object.fromEntries([...counters.byStatus].sort()),
      errors: Object.fromEntries([...counters.errors].sort()),
    },
    http_latency_ms: Object.fromEntries(
      [...routeLatency].sort().map(([k, v]) => [k, { n: v.length, p50: pct(v, 50), p95: pct(v, 95), p99: pct(v, 99) }]),
    ),
    invariant_violations: violations.length,
  };
  console.log('\n===== SIMULATION SUMMARY =====');
  console.log(JSON.stringify(summary, null, 2));
  if (violations.length) {
    console.error('\nVIOLATIONS:');
    for (const v of violations.slice(0, 50)) console.error(' - ' + v);
  }
  const ok = violations.length === 0 && delivered === all.length && all.length === ORDERS;
  console.log(ok ? '\nRESULT: PASS' : '\nRESULT: FAIL');
  process.exit(ok ? 0 : 1);
}

main().catch((err) => {
  console.error('simulation aborted:', (err as Error).message);
  process.exit(2);
});

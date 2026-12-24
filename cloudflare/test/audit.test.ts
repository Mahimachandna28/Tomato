// Regression tests added by the evaluation-readiness audit.
import { env } from 'cloudflare:workers';
import { describe, expect, it } from 'vitest';
import { signAccessToken } from '../src/auth/jwt';
import { runDurableObjectAlarm, runInDurableObject } from 'cloudflare:test';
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
  placeOrder,
  readyOrder,
  setStatus,
  sleep,
  waitForOffer,
} from './helpers';

const JWT = { secret: 'test-jwt-secret-that-is-long-enough-123456', issuer: 'tomato-live' };

describe('auth edge cases', () => {
  it('rejects an expired token with TOKEN_EXPIRED and a foreign-secret token with INVALID_TOKEN', async () => {
    const a = await actors({ riders: 0, restaurants: 0, customers: 1 });
    const me = await call('GET', '/api/auth/me', { token: a.customers[0]!.token });
    const ctx = { userId: me.body.user.id, role: 'customer' as const, actorId: a.customers[0]!.id };
    const expired = (await signAccessToken(ctx, { ...JWT, expiresInSeconds: -10 })).token;
    const r1 = await call('GET', '/api/orders', { token: expired });
    expect(r1.status).toBe(401);
    expect(r1.body.error.code).toBe('TOKEN_EXPIRED');
    const foreign = (
      await signAccessToken(ctx, {
        secret: 'another-secret-another-secret-123456',
        issuer: 'tomato-live',
        expiresInSeconds: 60,
      })
    ).token;
    const r2 = await call('GET', '/api/orders', { token: foreign });
    expect(r2.status).toBe(401);
    expect(r2.body.error.code).toBe('INVALID_TOKEN');
    const wrongIss = (await signAccessToken(ctx, { ...JWT, issuer: 'someone-else', expiresInSeconds: 60 })).token;
    expect((await call('GET', '/api/orders', { token: wrongIss })).body.error.code).toBe('INVALID_TOKEN');
    const noBearer = await call('GET', '/api/orders', { headers: { Authorization: a.customers[0]!.token } });
    expect(noBearer.status).toBe(401);
  });

  it('every error has the same JSON shape', async () => {
    const r = await call('POST', '/api/orders', { token: 'x.y.z', body: {} });
    expect(r.body).toEqual({ success: false, error: { code: 'INVALID_TOKEN', message: expect.any(String) } });
  });
});

describe('rate limiting (bonus)', () => {
  it('login is limited to 20 per minute per IP with 429 RATE_LIMITED and Retry-After', async () => {
    const ip = `203.0.113.${Math.floor(Math.random() * 250)}`;
    const statuses: number[] = [];
    let last: { status: number; body: any; headers: Headers } | null = null;
    for (let i = 0; i < 22; i++) {
      last = await call('POST', '/api/auth/login', {
        body: { email: 'nobody@test.local', password: 'whatever12' },
        headers: { 'cf-connecting-ip': ip },
      });
      statuses.push(last.status);
    }
    expect(statuses.slice(0, 20).every((s) => s === 401)).toBe(true);
    expect(statuses.slice(20)).toEqual([429, 429]);
    expect(last!.body.error.code).toBe('RATE_LIMITED');
    expect(last!.headers.get('Retry-After')).toBe('60');
    // another IP is unaffected
    const other = await call('POST', '/api/auth/login', {
      body: { email: 'nobody@test.local', password: 'whatever12' },
      headers: { 'cf-connecting-ip': '198.51.100.7' },
    });
    expect(other.status).toBe(401);
  });

  it('rider location is limited per rider (120 per minute)', async () => {
    const a = await actors({ riders: 2, restaurants: 0, customers: 0 });
    const [r1, r2] = a.riders;
    const results = await Promise.all(
      Array.from({ length: 125 }, () =>
        call('POST', `/api/riders/${r1!.id}/location`, { token: r1!.token, body: { lat: NEAR.lat, lng: NEAR.lng } }),
      ),
    );
    expect(results.filter((r) => r.status === 200)).toHaveLength(120);
    expect(results.filter((r) => r.status === 429)).toHaveLength(5);
    expect(
      (
        await call('POST', `/api/riders/${r2!.id}/location`, {
          token: r2!.token,
          body: { lat: NEAR.lat, lng: NEAR.lng },
        })
      ).status,
    ).toBe(200);
  });
});

describe('location store', () => {
  it('stores coordinates and a server timestamp; nearest-first; stale riders excluded', async () => {
    await parkAllRiders();
    const a = await actors({ riders: 3, restaurants: 0, customers: 0 });
    const [near, mid, stale] = a.riders;
    await place(near!.id, near!.token, NEAR.lat + 0.001, NEAR.lng);
    await place(mid!.id, mid!.token, NEAR.lat + 0.01, NEAR.lng);
    await place(stale!.id, stale!.token, NEAR.lat + 0.0005, NEAR.lng);
    await db()
      .prepare("UPDATE riders SET last_seen_at = CAST(unixepoch('subsec')*1000 AS INTEGER) - 61000 WHERE id = ?")
      .bind(stale!.id)
      .run();

    const prof = await call('GET', `/api/riders/${near!.id}`, { token: near!.token });
    expect(prof.body.status).toBe('ONLINE');
    expect(prof.body.location.lat).toBeCloseTo(NEAR.lat + 0.001, 6);
    expect(Date.now() - Date.parse(prof.body.location.recorded_at)).toBeLessThan(10_000);

    const admin = await adminToken();
    const r = await call('GET', `/api/riders/nearby?lat=${NEAR.lat}&lng=${NEAR.lng}&radius_km=5`, { token: admin });
    expect(r.status).toBe(200);
    const ids = r.body.riders.map((x: { rider_id: string }) => x.rider_id);
    expect(ids.slice(0, 2)).toEqual([near!.id, mid!.id]);
    expect(ids).not.toContain(stale!.id);
    const d = r.body.riders.map((x: { distance_km: number }) => x.distance_km);
    expect([...d].sort((x, y) => x - y)).toEqual(d);

    // evaluator riders stay listed (the evaluator uses this endpoint) but are tagged; real riders are not
    expect(r.body.riders.find((x: { rider_id: string }) => x.rider_id === near!.id).is_eval).toBe(true);
    await db().prepare('UPDATE riders SET is_eval = 0 WHERE id = ?').bind(mid!.id).run();
    const again = await call('GET', `/api/riders/nearby?lat=${NEAR.lat}&lng=${NEAR.lng}&radius_km=5`, {
      token: admin,
    });
    expect(again.body.riders.find((x: { rider_id: string }) => x.rider_id === mid!.id).is_eval).toBe(false);
  });
});

async function adminToken(): Promise<string> {
  const id = crypto.randomUUID();
  await db()
    .prepare(
      "INSERT INTO users (id, email, password_hash, role, name, created_at, updated_at) VALUES (?, ?, 'disabled$token-only', 'admin', 'Audit Admin', 0, 0)",
    )
    .bind(id, `audit-admin-${id}@test.local`)
    .run();
  return (await signAccessToken({ userId: id, role: 'admin' }, { ...JWT, expiresInSeconds: 600 })).token;
}

describe('dispatch: offline riders', () => {
  it('a rider silent for 60 s cannot accept a pending offer; the order moves to the next rider', async () => {
    await parkAllRiders();
    const a = await actors({ riders: 2, restaurants: 1, customers: 1 });
    const o = await readyOrder(a);
    let first: { rider: (typeof a.riders)[number]; offerId: string } | null = null;
    for (let i = 0; i < 100 && !first; i++) {
      for (const r of a.riders) {
        const f = (await offersOf(r)).find((x) => x.order_id === o.id);
        if (f) first = { rider: r, offerId: f.offer_id };
      }
      if (!first) await sleep(150);
    }
    expect(first).not.toBeNull();
    await db()
      .prepare("UPDATE riders SET last_seen_at = CAST(unixepoch('subsec')*1000 AS INTEGER) - 61000 WHERE id = ?")
      .bind(first!.rider.id)
      .run();
    const acc = await call('POST', `/api/riders/${first!.rider.id}/offers/${first!.offerId}/accept`, {
      token: first!.rider.token,
    });
    expect(acc.status).toBe(409);
    expect(acc.body.error.code).toBe('RIDER_OFFLINE');
    const s = await db()
      .prepare('SELECT status, response_reason FROM delivery_offers WHERE id = ?')
      .bind(first!.offerId)
      .first<{ status: string; response_reason: string }>();
    expect(s).toEqual({ status: 'CANCELLED', response_reason: 'rider_offline' });
    const other = a.riders.find((r) => r.id !== first!.rider.id)!;
    await waitForOffer(other, o.id);
    const n = await db()
      .prepare('SELECT active_count FROM riders WHERE id = ?')
      .bind(first!.rider.id)
      .first<{ active_count: number }>();
    expect(n!.active_count).toBe(0);
  });

  it('dispatch never creates offers for riders that are offline', async () => {
    await parkAllRiders();
    const a = await actors({ riders: 1, restaurants: 1, customers: 1 });
    await db()
      .prepare("UPDATE riders SET last_seen_at = CAST(unixepoch('subsec')*1000 AS INTEGER) - 61000 WHERE id = ?")
      .bind(a.riders[0]!.id)
      .run();
    const o = await readyOrder(a);
    const r = unwrap(await coordinator(env).dispatch(o.id));
    expect(r.kind).toBe('no_candidates');
    const n = await db()
      .prepare('SELECT count(*) AS n FROM delivery_offers WHERE order_id = ?')
      .bind(o.id)
      .first<{ n: number }>();
    expect(n!.n).toBe(0);
  });
});

describe('order state under concurrency', () => {
  it('concurrent conflicting transitions leave one consistent state', async () => {
    const a = await actors({ riders: 0, restaurants: 1, customers: 1 });
    const o = await placeOrder(a.customers[0]!.token, a.restaurants[0]!.id);
    const results = await Promise.all([
      setStatus(a.customers[0]!.token, o.id, 'CANCELLED', 'race'),
      setStatus(a.restaurants[0]!.token, o.id, 'CANCELLED', 'race'),
      setStatus(a.customers[0]!.token, o.id, 'CANCELLED', 'race'),
    ]);
    expect(results.every((r) => r.status === 200)).toBe(true);
    const ev = await db()
      .prepare("SELECT count(*) AS n FROM order_events WHERE order_id = ? AND to_status = 'CANCELLED'")
      .bind(o.id)
      .first<{ n: number }>();
    expect(ev!.n).toBe(1);
  });
});

describe('dispatch queue consumer (concurrent batch handling)', () => {
  it('duplicate messages in one batch, handled concurrently, create one offer per order and ack every message', async () => {
    await parkAllRiders();
    const a = await actors({ riders: 4, restaurants: 1, customers: 1 });
    const orders = [];
    for (let i = 0; i < 3; i++) orders.push(await readyOrder(a));
    // let the normal order_ready dispatch settle, then clear its offers to start clean
    await sleep(800);
    await db()
      .prepare(
        `UPDATE delivery_offers SET status = 'CANCELLED', response_reason = 'test' WHERE status = 'PENDING' AND order_id IN (?, ?, ?)`,
      )
      .bind(orders[0]!.id, orders[1]!.id, orders[2]!.id)
      .run();
    const acked: string[] = [];
    const retried: string[] = [];
    const messages = orders.flatMap((o) =>
      Array.from({ length: 4 }, (_, k) => {
        const id = `${o.id}-${k}`;
        return {
          id,
          timestamp: new Date(),
          attempts: 1,
          body: { job_id: crypto.randomUUID(), order_id: o.id, trigger: 'retry' as const, attempt: 1 },
          ack: () => acked.push(id),
          retry: () => retried.push(id),
        };
      }),
    );
    const worker = (await import('../src/index')).default;
    await worker.queue!({ queue: 'tomato-dispatch', messages, ackAll() {}, retryAll() {} } as never, env as never);
    expect(retried).toEqual([]);
    expect(acked.sort()).toEqual(messages.map((m) => m.id).sort());
    for (const o of orders) {
      const n = await db()
        .prepare("SELECT count(*) AS n FROM delivery_offers WHERE order_id = ? AND status = 'PENDING'")
        .bind(o.id)
        .first<{ n: number }>();
      expect(n!.n).toBe(1);
    }
  });
});

describe('coordinator placement', () => {
  it('an old (renamed) coordinator instance ignores its leftover alarm; the live one handles expiry', async () => {
    await parkAllRiders();
    const a = await actors({ riders: 1, restaurants: 1, customers: 1 });
    const o = await readyOrder(a);
    await waitForOffer(a.riders[0]!, o.id);
    // make the live offer overdue without letting any alarm run yet
    await db()
      .prepare(
        "UPDATE delivery_offers SET expires_at = CAST(unixepoch('subsec')*1000 AS INTEGER) - 1000 WHERE order_id = ? AND status = 'PENDING'",
      )
      .bind(o.id)
      .run();
    const stale = env.COORDINATOR.get(env.COORDINATOR.idFromName('global'));
    await runInDurableObject(stale, (_instance, state) => state.storage.setAlarm(Date.now() + 60_000));
    await runDurableObjectAlarm(stale);
    const before = await db()
      .prepare("SELECT count(*) AS n FROM delivery_offers WHERE order_id = ? AND status = 'PENDING'")
      .bind(o.id)
      .first<{ n: number }>();
    expect(before!.n).toBe(1); // the old instance did not act as a second writer
    await runDurableObjectAlarm(coordinator(env));
    const after = await db()
      .prepare("SELECT count(*) AS n FROM delivery_offers WHERE order_id = ? AND status = 'EXPIRED'")
      .bind(o.id)
      .first<{ n: number }>();
    expect(after!.n).toBe(1);
  });
});

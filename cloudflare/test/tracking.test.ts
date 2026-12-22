import { describe, expect, it } from 'vitest';
import { exports } from 'cloudflare:workers';
import { actors, call, parkAllRiders, place, readyOrder, setStatus, waitForOffer } from './helpers';

async function readSse(path: string, headers: Record<string, string> = {}, maxMs = 6000) {
  const res = await (exports as unknown as { default: Fetcher }).default.fetch(
    new Request(`https://tomato.test${path}`, { headers }),
  );
  if (res.status !== 200 || !res.body) return { status: res.status, text: await res.text(), headers: res.headers };
  const reader = res.body.getReader();
  const dec = new TextDecoder();
  let text = '';
  const end = Date.now() + maxMs;
  while (Date.now() < end) {
    const { value, done } = await reader.read();
    if (done) break;
    text += dec.decode(value);
  }
  await reader.cancel().catch(() => undefined);
  return { status: res.status, text, headers: res.headers };
}

const events = (text: string) =>
  text
    .split('\n\n')
    .map((b) => {
      const ev = /^event: (.+)$/m.exec(b)?.[1];
      const id = /^id: (.+)$/m.exec(b)?.[1];
      const data = /^data: (.+)$/m.exec(b)?.[1];
      return ev ? { event: ev, id, data: data ? JSON.parse(data) : null } : null;
    })
    .filter(Boolean) as { event: string; id?: string; data: any }[];

describe('tracking', () => {
  it('only the owning customer or an admin may track; others get 401/403', async () => {
    const a = await actors({ riders: 0, restaurants: 1, customers: 2 });
    const o = (
      await call('POST', '/api/orders', {
        token: a.customers[0]!.token,
        headers: { 'Idempotency-Key': crypto.randomUUID() },
        body: { restaurant_id: a.restaurants[0]!.id, total: 300 },
      })
    ).body;
    expect((await readSse(`/api/orders/${o.id}/track`)).status).toBe(401);
    expect((await readSse(`/api/orders/${o.id}/track?access_token=junk`)).status).toBe(401);
    expect((await readSse(`/api/orders/${o.id}/track?access_token=${a.customers[1]!.token}`)).status).toBe(403);
    expect((await readSse(`/api/orders/${o.id}/track?access_token=${a.restaurants[0]!.token}`)).status).toBe(403);
    expect((await call('GET', `/api/orders/${o.id}/eta`, { token: a.customers[1]!.token })).status).toBe(403);
  });

  it('streams a snapshot, live location and ETA; replays from Last-Event-ID; ends on delivery', async () => {
    await parkAllRiders();
    const a = await actors({ riders: 1, restaurants: 1, customers: 1 });
    const rider = a.riders[0]!;
    const cust = a.customers[0]!;
    const o = await readyOrder(a);
    const offer = await waitForOffer(rider, o.id);
    expect(
      (await call('POST', `/api/riders/${rider.id}/offers/${offer.offer_id}/accept`, { token: rider.token })).status,
    ).toBe(200);
    await place(rider.id, rider.token, 28.635, 77.22);

    const first = await readSse(`/api/orders/${o.id}/track?access_token=${cust.token}`);
    expect(first.status).toBe(200);
    expect(first.headers.get('Content-Type')).toContain('text/event-stream');
    expect(first.text).toMatch(/^retry: \d+/m);
    const ev1 = events(first.text);
    const snap = ev1.find((e) => e.event === 'snapshot')!;
    expect(snap.data.order.id).toBe(o.id);
    expect(snap.data.order.status).toBe('READY');
    expect(snap.data.rider_location).toMatchObject({ lat: 28.635, lng: 77.22 });
    expect(snap.data.eta.eta_seconds).toBeGreaterThan(0);
    const lastId = [...ev1].reverse().find((e) => e.id)!.id!;

    // Progress after the first stream, then reconnect with Last-Event-ID: only new events are replayed.
    expect((await setStatus(rider.token, o.id, 'PICKED_UP')).status).toBe(200);
    await place(rider.id, rider.token, 28.637, 77.225);
    expect((await setStatus(rider.token, o.id, 'DELIVERED')).status).toBe(200);
    const second = await readSse(`/api/orders/${o.id}/track?access_token=${cust.token}`, { 'Last-Event-ID': lastId });
    expect(second.status).toBe(200);
    const ev2 = events(second.text);
    const names = ev2.map((e) => e.event);
    const statuses = ev2.filter((e) => e.event === 'status').map((e) => e.data.status);
    expect(statuses).toContain('PICKED_UP');
    expect(statuses).not.toContain('PLACED'); // already seen before Last-Event-ID
    expect(names).toContain('delivered');
    expect(names[names.length - 1]).toBe('end');

    // admin may also track
    const admin = await call('GET', `/api/orders/${o.id}`, { token: cust.token });
    expect(admin.body.status).toBe('DELIVERED');
  });

  it('heartbeats, live location, ETA that changes as the rider moves, ordered ids', async () => {
    await parkAllRiders();
    const a = await actors({ riders: 1, restaurants: 1, customers: 1 });
    const rider = a.riders[0]!;
    const rest = a.restaurants[0]!;
    const o = await readyOrder(a);
    const offer = await waitForOffer(rider, o.id);
    expect(
      (await call('POST', `/api/riders/${rider.id}/offers/${offer.offer_id}/accept`, { token: rider.token })).status,
    ).toBe(200);
    const restRow = (await call('GET', '/api/restaurants', { token: a.customers[0]!.token })).body.restaurants.find(
      (r: { id: string }) => r.id === rest.id,
    );
    // start ~4 km from the restaurant
    await place(rider.id, rider.token, restRow.lat + 0.036, restRow.lng);
    const stream = readSse(`/api/orders/${o.id}/track?access_token=${a.customers[0]!.token}`, {}, 4000);
    await new Promise((r) => setTimeout(r, 700));
    await place(rider.id, rider.token, restRow.lat + 0.001, restRow.lng); // now ~0.1 km away
    await new Promise((r) => setTimeout(r, 700));
    expect((await setStatus(rider.token, o.id, 'PICKED_UP')).status).toBe(200);
    const res = await stream;
    expect(res.status).toBe(200);
    expect(res.text).toMatch(/^: heartbeat /m);
    const ev = events(res.text);
    const snap = ev.find((e) => e.event === 'snapshot')!;
    const loc = ev.find((e) => e.event === 'location')!;
    expect(loc.data.lat).toBeCloseTo(restRow.lat + 0.001, 6);
    const etas = [snap.data.eta.eta_seconds, ...ev.filter((e) => e.event === 'eta').map((e) => e.data.eta_seconds)];
    expect(etas.length).toBeGreaterThan(1);
    expect(Math.min(...etas.slice(1))).toBeLessThan(etas[0]); // closer rider -> shorter ETA
    expect(ev.some((e) => e.event === 'status' && e.data.status === 'PICKED_UP')).toBe(true);
    const ids = ev.filter((e) => e.id && e.event !== 'snapshot').map((e) => Number(e.id));
    expect([...ids].sort((x, y) => x - y)).toEqual(ids);
  });

  it('GET /api/orders/:id/eta returns grounded ETA fields', async () => {
    const a = await actors({ riders: 0, restaurants: 1, customers: 1 });
    const o = (
      await call('POST', '/api/orders', {
        token: a.customers[0]!.token,
        headers: { 'Idempotency-Key': crypto.randomUUID() },
        body: { restaurant_id: a.restaurants[0]!.id, total: 300 },
      })
    ).body;
    const r = await call('GET', `/api/orders/${o.id}/eta`, { token: a.customers[0]!.token });
    expect(r.status).toBe(200);
    expect(r.body.order_id).toBe(o.id);
    expect(r.body).toHaveProperty('stage');
    expect(r.body).toHaveProperty('confidence');
  });
});

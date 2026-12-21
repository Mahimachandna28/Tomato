import type { AddressInfo } from 'node:net';
import type { Server } from 'node:http';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createApp } from '../../src/app';
import { prisma } from '../../src/database/prisma';
import { sseGateway } from '../../src/gateways/sse.gateway';
import { dispatchService } from '../../src/modules/dispatch/dispatch.service';
import { locationStore } from '../../src/modules/riders/location.store';
import { closeQueues } from '../../src/queues/queues';
import { resetState } from '../helpers/db';
import { createCustomer, DELHI } from '../helpers/factories';
import { onlineRider, readyOrder, waitFor } from '../helpers/flow';
import { ping } from '../helpers/location';
import { acceptOffer } from '../helpers/offers';
import { setStatus } from '../helpers/orders';
import { openSse } from '../helpers/sse';

const app = createApp();
let server: Server;
let base: string;

beforeAll(async () => {
  server = app.listen(0);
  await new Promise((r) => server.once('listening', r));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterAll(async () => {
  server.closeAllConnections();
  await new Promise((r) => server.close(r));
});

const auth = (token: string) => ({ Authorization: `Bearer ${token}` });

describe('live tracking over SSE', () => {
  beforeEach(async () => {
    await closeQueues();
    await resetState();
  });

  it('sends correct headers and an initial snapshot with an event id', async () => {
    const { orderId, customer } = await readyOrder(app);
    const conn = await openSse(base, `/api/orders/${orderId}/track`, auth(customer.token));
    expect(conn.status).toBe(200);
    expect(conn.headers['content-type']).toMatch(/^text\/event-stream/);
    expect(conn.headers['cache-control']).toMatch(/no-cache/);
    const snap = await conn.waitFor((e) => e.event === 'snapshot');
    const data = snap.data as { order: { id: string; status: string; total: number }; eta: { eta_seconds: number } };
    expect(data.order).toMatchObject({ id: orderId, status: 'READY', total: 500 });
    expect(data.eta.eta_seconds).toBeGreaterThan(0);
    expect(snap.id).toMatch(/^\d+$/);
    // Heartbeats keep intermediaries from closing idle streams.
    await waitFor(async () => conn.raw.includes(': heartbeat'), 3_000);
    conn.close();
  });

  it('rejects other customers and unauthenticated clients; accepts ?access_token for EventSource', async () => {
    const { orderId, customer } = await readyOrder(app);
    const other = await createCustomer();
    const denied = await openSse(base, `/api/orders/${orderId}/track`, auth(other.token));
    expect(denied.status).toBe(403);
    expect((await openSse(base, `/api/orders/${orderId}/track`)).status).toBe(401);
    const viaQuery = await openSse(base, `/api/orders/${orderId}/track?access_token=${customer.token}`);
    expect(viaQuery.status).toBe(200);
    viaQuery.close();
  });

  it('streams assignment, rider GPS, ETA updates and delivery, then stops location', async () => {
    const rider = await onlineRider(app, 0.003);
    const { orderId, customer } = await readyOrder(app, { delivery: { lat: DELHI.lat + 0.02, lng: DELHI.lng } });
    const conn = await openSse(base, `/api/orders/${orderId}/track`, auth(customer.token));
    await conn.waitFor((e) => e.event === 'snapshot');

    const offer = await dispatchService.runDispatch(orderId);
    if (offer.kind !== 'offered') throw new Error(offer.kind);
    await conn.waitFor((e) => e.event === 'dispatch');
    await acceptOffer(app, rider.id, rider.token, offer.offerId);
    const assigned = await conn.waitFor((e) => e.event === 'rider_assigned');
    expect((assigned.data as { payload: { rider_id: string } }).payload.rider_id).toBe(rider.id);
    expect(assigned.id).toMatch(/^\d+$/);

    await setStatus(app, rider.token, orderId, 'PICKED_UP');
    await conn.waitFor((e) => e.event === 'status' && (e.data as { status: string }).status === 'PICKED_UP');
    const etaBefore = (
      await conn.waitFor((e) => e.event === 'eta' && (e.data as { stage: string }).stage === 'rider_to_customer')
    ).data as { eta_seconds: number };

    await ping(app, rider.id, rider.token, DELHI.lat + 0.015, DELHI.lng);
    const loc = await conn.waitFor((e) => e.event === 'location');
    expect(loc.data).toMatchObject({ order_id: orderId, rider_id: rider.id, lat: DELHI.lat + 0.015, lng: DELHI.lng });
    expect(loc.id).toBeUndefined(); // ephemeral: does not move Last-Event-ID
    const etaAfter = await conn.waitFor(
      (e) => e.event === 'eta' && (e.data as { eta_seconds: number }).eta_seconds < etaBefore.eta_seconds,
    );
    expect((etaAfter.data as { eta_seconds: number }).eta_seconds).toBeLessThan(etaBefore.eta_seconds);

    await setStatus(app, rider.token, orderId, 'DELIVERED');
    await conn.waitFor((e) => e.event === 'delivered');
    await conn.waitFor((e) => e.event === 'end');
    await conn.ended;
    expect(await locationStore.activeOrders(rider.id)).not.toContain(orderId);
    const before = conn.events.length;
    await ping(app, rider.id, rider.token, DELHI.lat + 0.02, DELHI.lng);
    expect(conn.events.length).toBe(before);
    await waitFor(async () => sseGateway.connectionCount() === 0, 2_000);
  });

  it('replays missed events after Last-Event-ID and returns 204 once finished', async () => {
    const { orderId, customer } = await readyOrder(app);
    const history = await prisma.orderEvent.findMany({ where: { orderId }, orderBy: { id: 'asc' } });
    const placed = history[0]!;
    const conn = await openSse(base, `/api/orders/${orderId}/track`, {
      ...auth(customer.token),
      'Last-Event-ID': placed.id.toString(),
    });
    await conn.waitFor((e) => e.event === 'snapshot');
    const replayed = conn.events
      .filter((e) => e.id && e.event !== 'snapshot')
      .map((e) => (e.data as { type: string }).type);
    expect(replayed).toEqual(history.slice(1).map((h) => h.type));
    conn.close();

    const admin = await prisma.user.create({
      data: { email: 'ops@x.io', passwordHash: 'x', role: 'admin', name: 'ops' },
    });
    const { signAccessToken } = await import('../../src/modules/auth/token.service');
    const adminToken = signAccessToken({ userId: admin.id, role: 'admin' }).token;
    await setStatus(app, adminToken, orderId, 'CANCELLED');
    const latest = await prisma.orderEvent.findFirstOrThrow({ where: { orderId }, orderBy: { id: 'desc' } });
    const done = await openSse(base, `/api/orders/${orderId}/track`, {
      ...auth(customer.token),
      'Last-Event-ID': latest.id.toString(),
    });
    expect(done.status).toBe(204);
  });

  it('cleans up subscriptions when the client disconnects', async () => {
    const { orderId, customer } = await readyOrder(app);
    const a = await openSse(base, `/api/orders/${orderId}/track`, auth(customer.token));
    const b = await openSse(base, `/api/orders/${orderId}/track`, auth(customer.token));
    await a.waitFor((e) => e.event === 'snapshot');
    await b.waitFor((e) => e.event === 'snapshot');
    expect(sseGateway.connectionCount()).toBe(2);
    a.close();
    b.close();
    await waitFor(async () => sseGateway.connectionCount() === 0, 3_000);
    // Customer to dropoff: dropoff defaults to the customer's saved location.
    expect(customer.customer.defaultLat).not.toBeNull();
  });
});

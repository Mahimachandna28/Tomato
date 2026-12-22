// Usage: BASE_URL=http://localhost:8787 N=10 node scripts/sse-under-load.mjs (run the simulator alongside for load).
// SSE tracking under concurrent load: N customers track their own orders while
// the simulator loads the same Worker. Streams are bounded (25 s), so the
// client reconnects with Last-Event-ID exactly like EventSource does.
import { createHmac, randomUUID } from 'node:crypto';

const B = process.env.BASE_URL ?? 'http://localhost:8787';
const N = Number(process.env.N ?? 10);
const j = async (m, p, { token, body, headers = {}, raw } = {}) => {
  const h = { 'content-type': 'application/json', ...headers };
  if (token) h.authorization = `Bearer ${token}`;
  const r = await fetch(B + p, { method: m, headers: h, body: raw ?? (body ? JSON.stringify(body) : undefined) });
  return { status: r.status, body: await r.json().catch(() => null) };
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const near = { lat: 28.7, lng: 77.1 }; // away from the simulator's area so its riders don't take these orders

const a = (await j('POST', '/api/eval/actors', { body: { riders: N, restaurants: 2, customers: N, near } })).body;
for (const r of a.riders) await j('POST', `/api/riders/${r.id}/location`, { token: r.token, body: near });

async function track(orderId, token, stop) {
  const seen = []; // {id, event, data}
  let last = null;
  let reconnects = -1;
  let heartbeats = 0;
  while (!stop.done) {
    reconnects++;
    const res = await fetch(`${B}/api/orders/${orderId}/track?access_token=${token}`, {
      headers: last ? { 'Last-Event-ID': String(last) } : {},
    });
    if (res.status !== 200) return { error: res.status };
    let buf = '';
    for await (const chunk of res.body) {
      buf += Buffer.from(chunk).toString();
      let i;
      while ((i = buf.indexOf('\n\n')) >= 0) {
        const frame = buf.slice(0, i);
        buf = buf.slice(i + 2);
        if (frame.startsWith(': heartbeat')) heartbeats++;
        const id = /^id: (\d+)$/m.exec(frame)?.[1];
        const ev = /^event: (\w+)$/m.exec(frame)?.[1];
        const data = /^data: (.*)$/m.exec(frame)?.[1];
        if (!ev) continue;
        if (id && Number(id) > 0) last = Number(id);
        seen.push({ id: id ? Number(id) : null, event: ev, data: data ? JSON.parse(data) : null });
        if (ev === 'end') stop.done = true;
      }
    }
  }
  return { seen, reconnects, heartbeats };
}

async function lifecycle(i) {
  const c = a.customers[i];
  const rest = a.restaurants[i % 2];
  const rider = a.riders[i];
  const o = (
    await j('POST', '/api/orders', {
      token: c.token,
      headers: { 'Idempotency-Key': randomUUID() },
      body: {
        restaurant_id: rest.id,
        items: [{ name: 'Dal', unit_price: 150, quantity: 1 }],
        delivery: { lat: near.lat + 0.01, lng: near.lng },
      },
    })
  ).body;
  const stop = { done: false };
  const tracker = track(o.id, c.token, stop);
  await sleep(300);
  const ev = JSON.stringify({
    id: 'evt_' + randomUUID(),
    type: 'payment.succeeded',
    created_at: new Date().toISOString(),
    data: { order_id: o.id, amount: o.total, currency: 'INR', payment_id: 'pay_' + randomUUID() },
  });
  const ts = Math.floor(Date.now() / 1000);
  await j('POST', '/api/payments/webhook', {
    raw: ev,
    headers: {
      'X-Signature': `t=${ts},v1=${createHmac('sha256', 'whsec_aiopen_r2_test').update(`${ts}.${ev}`).digest('hex')}`,
    },
  });
  await j('POST', `/api/orders/${o.id}/status`, { token: rest.token, body: { status: 'ACCEPTED' } });
  await j('POST', `/api/orders/${o.id}/status`, { token: rest.token, body: { status: 'READY' } });
  // whichever of our riders gets the offer accepts it
  let mine = null;
  for (let k = 0; k < 120 && !mine; k++) {
    for (const r of a.riders) {
      const off = (await j('GET', `/api/riders/${r.id}/offers`, { token: r.token })).body?.offers?.find(
        (x) => x.order_id === o.id,
      );
      if (off) {
        const acc = await j('POST', `/api/riders/${r.id}/offers/${off.offer_id}/accept`, { token: r.token });
        if (acc.status === 200) mine = r;
        break;
      }
    }
    if (!mine) await sleep(250);
  }
  if (!mine) return { order: o.id, error: 'never assigned' };
  // ride: several pings so location + ETA events flow, spanning a stream reconnect (> 25 s)
  for (let s = 0; s < 8; s++) {
    await j('POST', `/api/riders/${mine.id}/location`, {
      token: mine.token,
      body: { lat: near.lat + 0.001 * s, lng: near.lng },
    });
    await sleep(4000);
  }
  await j('POST', `/api/orders/${o.id}/status`, { token: mine.token, body: { status: 'PICKED_UP' } });
  await j('POST', `/api/riders/${mine.id}/location`, {
    token: mine.token,
    body: { lat: near.lat + 0.009, lng: near.lng },
  });
  await sleep(1500);
  await j('POST', `/api/orders/${o.id}/status`, { token: mine.token, body: { status: 'DELIVERED' } });
  const t = await tracker;
  return { order: o.id, ...t };
}

const t0 = Date.now();
const results = await Promise.all(Array.from({ length: N }, (_, i) => lifecycle(i)));
const report = results.map((r) => {
  if (r.error) return { order: r.order, error: r.error };
  const ids = r.seen.filter((e) => e.id && e.event !== 'snapshot').map((e) => e.id);
  const statuses = r.seen
    .filter((e) => e.event === 'status' || e.event === 'delivered')
    .map((e) => (e.event === 'delivered' ? 'DELIVERED' : e.data.status));
  const etas = r.seen.filter((e) => e.event === 'eta').map((e) => e.data.eta_seconds);
  return {
    reconnects: r.reconnects,
    heartbeats: r.heartbeats,
    ids_strictly_increasing: ids.every((v, k) => k === 0 || v > ids[k - 1]),
    duplicate_ids: ids.length - new Set(ids).size,
    statuses,
    locations: r.seen.filter((e) => e.event === 'location').length,
    eta_values: etas.length,
    eta_changed: new Set(etas).size > 1,
    got_rider_assigned: r.seen.some((e) => e.event === 'rider_assigned'),
    ended: r.seen.at(-1)?.event === 'end',
  };
});
const ok = report.every(
  (r) =>
    !r.error &&
    r.ids_strictly_increasing &&
    r.duplicate_ids === 0 &&
    r.ended &&
    r.got_rider_assigned &&
    JSON.stringify(r.statuses.filter((s) => s !== 'PLACED')) ===
      JSON.stringify(['ACCEPTED', 'READY', 'PICKED_UP', 'DELIVERED']) &&
    r.locations > 0 &&
    r.eta_changed &&
    r.reconnects >= 1,
);
console.log(JSON.stringify({ streams: N, seconds: (Date.now() - t0) / 1000, all_ok: ok, per_stream: report }, null, 1));
process.exit(ok ? 0 : 1);

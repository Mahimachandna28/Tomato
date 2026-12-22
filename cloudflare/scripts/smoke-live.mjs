// End-to-end check of a deployed Tomato Live Worker. Uses only public endpoints
// and the seeded demo accounts; creates real orders in the target database.
//
//   BASE_URL=https://tomato-live.<subdomain>.workers.dev \
//   PAYMENT_WEBHOOK_SECRET=whsec_aiopen_r2_test \
//   ADMIN_PASSWORD=... node scripts/smoke-live.mjs
//
// Every check prints PASS/FAIL with the observed value; the exit code is the
// number of failures. Secrets are read from the environment and never printed.
import { createHmac, randomUUID } from 'node:crypto';

const BASE = (process.env.BASE_URL ?? '').replace(/\/$/, '');
const SECRET = process.env.PAYMENT_WEBHOOK_SECRET;
const ADMIN_PASSWORD = process.env.ADMIN_PASSWORD;
const SKIP_SLOW = process.env.SKIP_SLOW === 'true';
if (!BASE || !SECRET) {
  console.error('BASE_URL and PAYMENT_WEBHOOK_SECRET are required');
  process.exit(2);
}

let failures = 0;
const check = (name, ok, observed) => {
  if (!ok) failures++;
  console.log(
    `${ok ? 'PASS' : 'FAIL'}  ${name}${observed === undefined ? '' : `  -> ${typeof observed === 'string' ? observed : JSON.stringify(observed)}`}`,
  );
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function call(method, path, { token, body, headers = {}, raw } = {}) {
  const h = { ...headers };
  if (token) h.Authorization = `Bearer ${token}`;
  let payload = raw;
  if (body !== undefined) {
    h['Content-Type'] = 'application/json';
    payload = JSON.stringify(body);
  }
  const t0 = Date.now();
  const res = await fetch(BASE + path, { method, headers: h, body: payload });
  const text = await res.text();
  let json = text;
  try {
    json = text ? JSON.parse(text) : null;
  } catch {
    /* text */
  }
  return { status: res.status, body: json, headers: res.headers, ms: Date.now() - t0 };
}

const sign = (raw, ts = Math.floor(Date.now() / 1000)) =>
  `t=${ts},v1=${createHmac('sha256', SECRET).update(`${ts}.${raw}`).digest('hex')}`;
async function webhook(event) {
  const raw = JSON.stringify(event);
  return call('POST', '/api/payments/webhook', {
    raw,
    headers: { 'Content-Type': 'application/json', 'X-Signature': sign(raw) },
  });
}

async function login(email, password) {
  const r = await call('POST', '/api/auth/login', { body: { email, password } });
  check(`login ${email}`, r.status === 200 && r.body.token, `${r.status} in ${r.ms} ms`);
  return r.body;
}

async function waitFor(fn, timeoutMs, stepMs = 1000) {
  const end = Date.now() + timeoutMs;
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() > end) return null;
    await sleep(stepMs);
  }
}

async function readSse(path, ms) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), ms);
  let text = '';
  let status = 0;
  try {
    const res = await fetch(BASE + path, { signal: ctrl.signal, headers: { Accept: 'text/event-stream' } });
    status = res.status;
    if (res.status !== 200) return { status, text: await res.text() };
    const reader = res.body.getReader();
    const dec = new TextDecoder();
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      text += dec.decode(value);
    }
  } catch {
    /* aborted after ms */
  } finally {
    clearTimeout(timer);
  }
  return { status, text };
}

// ------------------------------------------------------------------ platform
console.log(`Target: ${BASE}\n`);
{
  const health = await call('GET', '/health');
  check('GET /health', health.status === 200 && health.body.status === 'ok', health.body);
  const ready = await call('GET', '/ready');
  check('GET /ready (D1, Durable Object, secrets)', ready.status === 200, ready.body);
  const spec = await call('GET', '/openapi.json');
  const required = [
    '/api/orders',
    '/api/orders/{id}/status',
    '/api/riders/{id}/location',
    '/api/riders/{id}/offers/{offerId}/accept',
    '/api/riders/{id}/offers',
    '/api/orders/{id}',
    '/api/orders/{id}/track',
    '/api/support/ask',
    '/api/payments/webhook',
    '/api/eval/actors',
  ];
  check(
    'GET /openapi.json lists the 10 challenge endpoints',
    spec.status === 200 && required.every((p) => spec.body.paths?.[p]),
    `${Object.keys(spec.body.paths ?? {}).length} paths`,
  );
  const docs = await call('GET', '/docs');
  check(
    'GET /docs (Swagger UI)',
    docs.status === 200 && String(docs.body).includes('swagger-ui'),
    docs.headers.get('content-type'),
  );
  const sw = await call('GET', '/swagger/swagger-ui-bundle.js');
  check('Swagger UI bundle served', sw.status === 200, `${String(sw.body).length} bytes`);
  const home = await call('GET', '/');
  check(
    'GET / (web app)',
    home.status === 200 && String(home.body).includes('assets/app.js'),
    home.headers.get('content-security-policy')?.slice(0, 40),
  );
  const cfg = await call('GET', '/assets/config.js');
  check('web app talks to the same origin (API_BASE = "")', String(cfg.body).includes("API_BASE = ''"));
  const spa = await call('GET', '/orders/anything');
  check('SPA fallback for client routes', spa.status === 200 && String(spa.body).includes('assets/app.js'));
  const nf = await call('GET', '/api/does-not-exist');
  check('unknown API route -> 404 ROUTE_NOT_FOUND', nf.status === 404 && nf.body.error?.code === 'ROUTE_NOT_FOUND');
}

// ------------------------------------------------------------------ auth
const customer = await login('customer1@tomato.local', 'Password123!');
const customer2 = await login('customer2@tomato.local', 'Password123!');
const restaurant = await login('restaurant1@tomato.local', 'Password123!');
const rider = await login('rider1@tomato.local', 'Password123!');
const rider2 = await login('rider2@tomato.local', 'Password123!');
const admin = ADMIN_PASSWORD ? await login('admin@tomato.local', ADMIN_PASSWORD) : null;
{
  const bad = await call('POST', '/api/auth/login', {
    body: { email: 'customer1@tomato.local', password: 'wrong-password' },
  });
  check(
    'wrong password -> 401 INVALID_CREDENTIALS',
    bad.status === 401 && bad.body.error?.code === 'INVALID_CREDENTIALS',
    `${bad.status} in ${bad.ms} ms`,
  );
  const me = await call('GET', '/api/auth/me', { token: customer.token });
  check('GET /api/auth/me', me.status === 200 && me.body.user.role === 'customer');
  const noTok = await call('GET', '/api/orders');
  check('no token -> 401', noTok.status === 401, noTok.body.error?.code);
  const wrongRole = await call('GET', '/api/riders/nearby?lat=28.63&lng=77.21', { token: customer.token });
  check('customer on admin endpoint -> 403', wrongRole.status === 403, wrongRole.body.error?.code);
}

const restaurants = (await call('GET', '/api/restaurants', { token: customer.token })).body.restaurants;
const spice = restaurants.find((r) => r.name === 'Spice Route');
check('GET /api/restaurants includes Spice Route', Boolean(spice), restaurants.length);

// Riders: rider1 next to the restaurant, rider2 a little further; pings every 5 s.
const riderId = rider.user.actor_id;
const rider2Id = rider2.user.actor_id;
const pos = {
  [riderId]: { lat: spice.lat + 0.002, lng: spice.lng + 0.001 },
  [rider2Id]: { lat: spice.lat + 0.01, lng: spice.lng + 0.008 },
};
const pingOnce = async (r, id) => call('POST', `/api/riders/${id}/location`, { token: r.token, body: pos[id] });
{
  const p = await pingOnce(rider, riderId);
  check('POST /api/riders/:id/location', p.status === 200, p.body);
  check('rider2 location', (await pingOnce(rider2, rider2Id)).status === 200);
  const other = await call('POST', `/api/riders/${rider2Id}/location`, { token: rider.token, body: pos[riderId] });
  check("rider cannot post another rider's location -> 403", other.status === 403);
  const invalid = await call('POST', `/api/riders/${riderId}/location`, {
    token: rider.token,
    body: { lat: 123, lng: 77 },
  });
  check(
    'invalid coordinates -> 400 VALIDATION_ERROR',
    invalid.status === 400 && invalid.body.error?.code === 'VALIDATION_ERROR',
  );
}
let pinging = new Set([riderId, rider2Id]);
const pinger = setInterval(() => {
  if (pinging.has(riderId)) void pingOnce(rider, riderId);
  if (pinging.has(rider2Id)) void pingOnce(rider2, rider2Id);
}, 5000);

// ------------------------------------------------------------------ orders + idempotency
const orderBody = {
  restaurant_id: spice.id,
  items: [{ name: 'Paneer Tikka', unit_price: 210, quantity: 2 }],
  delivery: { lat: spice.lat + 0.012, lng: spice.lng + 0.01, address: 'Smoke test' },
};
const key = `smoke-${randomUUID()}`;
const created = await call('POST', '/api/orders', {
  token: customer.token,
  body: orderBody,
  headers: { 'Idempotency-Key': key },
});
check('POST /api/orders -> 201 PLACED', created.status === 201 && created.body.status === 'PLACED', {
  status: created.status,
  total: created.body.total,
});
const order = created.body;
{
  const replay = await call('POST', '/api/orders', {
    token: customer.token,
    body: orderBody,
    headers: { 'Idempotency-Key': key },
  });
  check(
    'same Idempotency-Key replays the same order',
    replay.status === 201 && replay.body.id === order.id && replay.headers.get('idempotent-replayed') === 'true',
  );
  const reused = await call('POST', '/api/orders', {
    token: customer.token,
    body: { ...orderBody, notes: 'x' },
    headers: { 'Idempotency-Key': key },
  });
  check(
    'same key, different body -> 422 IDEMPOTENCY_KEY_REUSED',
    reused.status === 422 && reused.body.error?.code === 'IDEMPOTENCY_KEY_REUSED',
  );
  const nokey = await call('POST', '/api/orders', { token: customer.token, body: orderBody });
  check(
    'missing Idempotency-Key -> 400',
    nokey.status === 400 && nokey.body.error?.code === 'IDEMPOTENCY_KEY_REQUIRED',
  );
  const conc = `smoke-conc-${randomUUID()}`;
  const many = await Promise.all(
    Array.from({ length: 5 }, () =>
      call('POST', '/api/orders', { token: customer.token, body: orderBody, headers: { 'Idempotency-Key': conc } }),
    ),
  );
  check(
    '5 concurrent requests with one key -> one order',
    new Set(many.map((r) => r.body.id)).size === 1 && many.every((r) => r.status === 201),
    many.map((r) => r.status),
  );
  const got = await call('GET', `/api/orders/${order.id}`, { token: customer.token });
  check('GET /api/orders/:id (owner)', got.status === 200 && got.body.id === order.id);
  const foreign = await call('GET', `/api/orders/${order.id}`, { token: customer2.token });
  check("another customer's order -> 403", foreign.status === 403, foreign.body.error?.code);
  // tidy: cancel the concurrency order
  await call('POST', `/api/orders/${many[0].body.id}/status`, {
    token: customer.token,
    body: { status: 'CANCELLED', reason: 'smoke test' },
  });
}

// ------------------------------------------------------------------ payment webhook
{
  const early = await call('POST', `/api/orders/${order.id}/status`, {
    token: restaurant.token,
    body: { status: 'ACCEPTED' },
  });
  check(
    'accept before payment -> 409 PAYMENT_REQUIRED',
    early.status === 409 && early.body.error?.code === 'PAYMENT_REQUIRED',
  );
  const event = {
    id: `evt_smoke_${randomUUID()}`,
    type: 'payment.succeeded',
    data: { order_id: order.id, amount: order.total },
  };
  const raw = JSON.stringify(event);
  const post = (headers, body = raw) =>
    call('POST', '/api/payments/webhook', { raw: body, headers: { 'Content-Type': 'application/json', ...headers } });
  const missing = await post({});
  check(
    'webhook without signature -> 401 SIGNATURE_MISSING',
    missing.status === 401 && missing.body.error?.code === 'SIGNATURE_MISSING',
  );
  const ts = Math.floor(Date.now() / 1000);
  const wrong = await post({
    'X-Signature': `t=${ts},v1=${createHmac('sha256', 'whsec_wrong').update(`${ts}.${raw}`).digest('hex')}`,
  });
  check(
    'webhook with wrong secret -> 401 INVALID_SIGNATURE',
    wrong.status === 401 && wrong.body.error?.code === 'INVALID_SIGNATURE',
  );
  const tampered = await post(
    { 'X-Signature': sign(raw) },
    raw.replace(`"amount":${order.total}`, `"amount":${order.total - 1}`),
  );
  check(
    'webhook with tampered body -> 401 INVALID_SIGNATURE',
    tampered.status === 401 && tampered.body.error?.code === 'INVALID_SIGNATURE',
  );
  const stale = await post({ 'X-Signature': sign(raw, ts - 3600) });
  check(
    'webhook with stale timestamp -> 401 TIMESTAMP_OUT_OF_TOLERANCE',
    stale.status === 401 && stale.body.error?.code === 'TIMESTAMP_OUT_OF_TOLERANCE',
  );
  const mismatch = JSON.stringify({
    ...event,
    id: `evt_smoke_${randomUUID()}`,
    data: { order_id: order.id, amount: order.total + 5 },
  });
  const mm = await post({ 'X-Signature': sign(mismatch) }, mismatch);
  check(
    'webhook amount mismatch -> 422 AMOUNT_MISMATCH',
    mm.status === 422 && mm.body.error?.code === 'AMOUNT_MISMATCH',
  );
  const ok = await post({ 'X-Signature': sign(raw) });
  check(
    'valid webhook -> 200 processed, payment SUCCEEDED',
    ok.status === 200 && ok.body.status === 'processed' && ok.body.payment_status === 'SUCCEEDED',
    ok.body,
  );
  const dup = await post({ 'X-Signature': sign(raw) });
  check('duplicate event id -> 409 DUPLICATE_EVENT', dup.status === 409 && dup.body.error?.code === 'DUPLICATE_EVENT');
}

// ------------------------------------------------------------------ lifecycle + dispatch
let offer = null;
{
  const acc = await call('POST', `/api/orders/${order.id}/status`, {
    token: restaurant.token,
    body: { status: 'ACCEPTED' },
  });
  check('restaurant ACCEPTED after payment', acc.status === 200 && acc.body.status === 'ACCEPTED');
  const jump = await call('POST', `/api/orders/${order.id}/status`, {
    token: restaurant.token,
    body: { status: 'DELIVERED' },
  });
  check('illegal transition ACCEPTED -> DELIVERED -> 409', jump.status === 409, jump.body.error?.code);
  const t0 = Date.now();
  const ready = await call('POST', `/api/orders/${order.id}/status`, {
    token: restaurant.token,
    body: { status: 'READY' },
  });
  check('restaurant READY (dispatch starts asynchronously)', ready.status === 200 && ready.body.status === 'READY');
  offer = await waitFor(
    async () =>
      (await call('GET', `/api/riders/${riderId}/offers`, { token: rider.token })).body.offers?.find(
        (o) => o.order_id === order.id,
      ),
    30_000,
    500,
  );
  check(
    'nearest rider receives the offer (queue -> Durable Object)',
    Boolean(offer),
    offer ? `after ${Date.now() - t0} ms, expires_in_ms=${offer.expires_in_ms}` : 'no offer in 30 s',
  );
  const r2offers = (await call('GET', `/api/riders/${rider2Id}/offers`, { token: rider2.token })).body.offers ?? [];
  check('farther rider is not offered the same order', !r2offers.some((o) => o.order_id === order.id));
  const peek = await call('GET', `/api/riders/${riderId}/offers`, { token: rider2.token });
  check("rider cannot read another rider's offers -> 403", peek.status === 403);
}
if (offer) {
  const results = await Promise.all(
    Array.from({ length: 5 }, () =>
      call('POST', `/api/riders/${riderId}/offers/${offer.offer_id}/accept`, { token: rider.token }),
    ),
  );
  const assignments = new Set(results.filter((r) => r.status === 200).map((r) => r.body.assignment_id));
  check(
    '5 concurrent accepts -> one assignment',
    assignments.size === 1,
    results.map((r) => r.status),
  );
  const prof = await call('GET', `/api/riders/${riderId}`, { token: rider.token });
  check('rider capacity reserved (active_count = 1)', prof.body.active_count === 1, {
    active_count: prof.body.active_count,
    capacity: prof.body.capacity,
    status: prof.body.status,
  });

  // tracking
  const deny = await readSse(`/api/orders/${order.id}/track?access_token=${customer2.token}`, 4000);
  check('another customer cannot track -> 403', deny.status === 403);
  const anon = await readSse(`/api/orders/${order.id}/track`, 4000);
  check('tracking without token -> 401', anon.status === 401);
  const sse = await readSse(`/api/orders/${order.id}/track?access_token=${customer.token}`, 12_000);
  const snap = /event: snapshot\ndata: (.+)/.exec(sse.text);
  const snapshot = snap ? JSON.parse(snap[1]) : null;
  check(
    'SSE /track snapshot with rider location and ETA',
    sse.status === 200 && snapshot?.rider_location && snapshot?.eta,
    snapshot
      ? {
          status: snapshot.order.status,
          rider_location: snapshot.rider_location,
          eta_seconds: snapshot.eta.eta_seconds,
          stage: snapshot.eta.stage,
        }
      : sse.status,
  );
  check(
    'SSE sends retry hint and live events',
    /^retry: \d+/m.test(sse.text) && /event: (location|eta)/.test(sse.text),
    (sse.text.match(/^event: .+$/gm) ?? []).join(', '),
  );
  const lastId = [...sse.text.matchAll(/^id: (\d+)$/gm)].pop()?.[1];

  const eta = await call('GET', `/api/orders/${order.id}/eta`, { token: customer.token });
  check('GET /api/orders/:id/eta', eta.status === 200 && 'eta_seconds' in eta.body, {
    eta_seconds: eta.body.eta_seconds,
    confidence: eta.body.confidence,
  });

  const ask = await call('POST', '/api/support/ask', {
    token: customer.token,
    body: { question: 'Where is my order and when will it arrive?', order_id: order.id },
  });
  check(
    'POST /api/support/ask grounded answer (no AI key -> deterministic)',
    ask.status === 200 && ask.body.grounded === true && ask.body.answer.includes('Spice Route'),
    { mode: ask.body.mode, answer: ask.body.answer },
  );
  const askForeign = await call('POST', '/api/support/ask', {
    token: customer2.token,
    body: { question: 'status?', order_id: order.id },
  });
  check("support refuses another customer's order -> 403", askForeign.status === 403);

  const pu = await call('POST', `/api/orders/${order.id}/status`, {
    token: rider.token,
    body: { status: 'PICKED_UP' },
  });
  check('rider PICKED_UP', pu.status === 200 && pu.body.status === 'PICKED_UP');
  const dl = await call('POST', `/api/orders/${order.id}/status`, {
    token: rider.token,
    body: { status: 'DELIVERED' },
  });
  check('rider DELIVERED', dl.status === 200 && dl.body.status === 'DELIVERED');
  const prof2 = await call('GET', `/api/riders/${riderId}`, { token: rider.token });
  check('capacity released after delivery (active_count = 0)', prof2.body.active_count === 0);
  const replay = await readSse(
    `/api/orders/${order.id}/track?access_token=${customer.token}&lastEventId=${lastId}`,
    8000,
  );
  check(
    'SSE reconnect with Last-Event-ID replays only new events and ends',
    /"status":"PICKED_UP"/.test(replay.text) &&
      /event: delivered/.test(replay.text) &&
      /event: end/.test(replay.text) &&
      !/"status":"PLACED"/.test(replay.text),
    (replay.text.match(/^event: .+$/gm) ?? []).join(', '),
  );
}

// ------------------------------------------------------------------ admin
if (admin) {
  const list = await call('GET', '/api/orders?limit=5', { token: admin.token });
  check('admin GET /api/orders', list.status === 200 && Array.isArray(list.body.orders));
  const nearby = await call('GET', `/api/riders/nearby?lat=${spice.lat}&lng=${spice.lng}&radius_km=5`, {
    token: admin.token,
  });
  check(
    'admin GET /api/riders/nearby',
    nearby.status === 200 && nearby.body.riders.some((r) => r.rider_id === riderId),
    `${nearby.body.riders?.length} riders`,
  );
  const delays = await call('GET', '/api/support/delays?limit=5', { token: admin.token });
  check('admin GET /api/support/delays', delays.status === 200);
}

// ------------------------------------------------------------------ evaluator endpoint
{
  const ev = await call('POST', '/api/eval/actors', {
    body: { riders: 2, restaurants: 1, customers: 1, rider_capacity: 2, near: { lat: 12.9716, lng: 77.5946 } },
  });
  check(
    'POST /api/eval/actors -> 201 with tokens',
    ev.status === 201 &&
      ev.body.riders?.length === 2 &&
      ev.body.restaurants?.length === 1 &&
      ev.body.customers?.length === 1,
    `${ev.status} in ${ev.ms} ms`,
  );
  if (ev.status === 201) {
    const me = await call('GET', '/api/auth/me', { token: ev.body.riders[0].token });
    check('eval rider token works', me.status === 200 && me.body.user.actor_id === ev.body.riders[0].id);
    const bad = await call('POST', '/api/eval/actors', { body: { riders: 'many' } });
    check('eval actors validation -> 400', bad.status === 400);
    // full flow with eval actors (Bengaluru, away from the demo riders)
    const [er] = ev.body.riders;
    const ec = ev.body.customers[0];
    const erest = ev.body.restaurants[0];
    const o = await call('POST', '/api/orders', {
      token: ec.token,
      headers: { 'Idempotency-Key': randomUUID() },
      body: { restaurant_id: erest.id, total: 350 },
    });
    const pay = await webhook({
      id: `evt_smoke_${randomUUID()}`,
      type: 'payment.succeeded',
      data: { order_id: o.body.id, amount: 350 },
    });
    await call('POST', `/api/orders/${o.body.id}/status`, { token: erest.token, body: { status: 'ACCEPTED' } });
    await call('POST', `/api/orders/${o.body.id}/status`, { token: erest.token, body: { status: 'READY' } });
    const found = await waitFor(
      async () => {
        for (const r of ev.body.riders) {
          const f = (await call('GET', `/api/riders/${r.id}/offers`, { token: r.token })).body.offers?.find(
            (x) => x.order_id === o.body.id,
          );
          if (f) return { r, f };
        }
        return null;
      },
      30_000,
      500,
    );
    check(
      'eval actors: order -> paid -> READY -> offer to an eval rider',
      o.status === 201 && pay.status === 200 && Boolean(found),
    );
    if (found) {
      const a = await call('POST', `/api/riders/${found.r.id}/offers/${found.f.offer_id}/accept`, {
        token: found.r.token,
      });
      check('eval rider accepts', a.status === 200 && a.body.status === 'ACCEPTED');
    }
    void er;
  }
}

// ------------------------------------------------------------------ expiry + offline (slow)
if (!SKIP_SLOW) {
  // rider1 and rider2 online; new order -> offer to rider1; let it expire (30 s) -> rider2 gets it.
  const o = (
    await call('POST', '/api/orders', {
      token: customer.token,
      headers: { 'Idempotency-Key': randomUUID() },
      body: orderBody,
    })
  ).body;
  await webhook({
    id: `evt_smoke_${randomUUID()}`,
    type: 'payment.succeeded',
    data: { order_id: o.id, amount: o.total },
  });
  await call('POST', `/api/orders/${o.id}/status`, { token: restaurant.token, body: { status: 'ACCEPTED' } });
  await call('POST', `/api/orders/${o.id}/status`, { token: restaurant.token, body: { status: 'READY' } });
  const first = await waitFor(
    async () => {
      for (const [r, id] of [
        [rider, riderId],
        [rider2, rider2Id],
      ]) {
        const f = (await call('GET', `/api/riders/${id}/offers`, { token: r.token })).body.offers?.find(
          (x) => x.order_id === o.id,
        );
        if (f) return { r, id, f };
      }
      return null;
    },
    30_000,
    500,
  );
  check(
    'expiry test: first offer created',
    Boolean(first),
    first ? `rider ${first.id === riderId ? 'rider1' : 'rider2'}, expires_in_ms=${first.f.expires_in_ms}` : '',
  );
  if (first) {
    const t0 = Date.now();
    await sleep(first.f.expires_in_ms + 1500);
    const late = await call('POST', `/api/riders/${first.id}/offers/${first.f.offer_id}/accept`, {
      token: first.r.token,
    });
    check(
      'accept after 30 s -> 410 OFFER_EXPIRED',
      late.status === 410 && late.body.error?.code === 'OFFER_EXPIRED',
      `${late.status} after ${Date.now() - t0} ms`,
    );
    const [nr, nid] = first.id === riderId ? [rider2, rider2Id] : [rider, riderId];
    const second = await waitFor(
      async () =>
        (await call('GET', `/api/riders/${nid}/offers`, { token: nr.token })).body.offers?.find(
          (x) => x.order_id === o.id,
        ),
      30_000,
      500,
    );
    check('expired offer re-dispatched to the next rider', Boolean(second));
    if (second) {
      const rej = await call('POST', `/api/riders/${nid}/offers/${second.offer_id}/reject`, {
        token: nr.token,
        body: { reason: 'smoke test' },
      });
      check('rider rejects offer', rej.status === 200);
    }
  }
  await call('POST', `/api/orders/${o.id}/status`, {
    token: restaurant.token,
    body: { status: 'CANCELLED', reason: 'smoke test' },
  }).then((r) =>
    r.status === 200
      ? r
      : admin &&
        call('POST', `/api/orders/${o.id}/status`, {
          token: admin.token,
          body: { status: 'CANCELLED', reason: 'smoke test' },
        }),
  );

  // offline: stop rider2's pings; after 60 s it is offline.
  pinging = new Set([riderId]);
  const t0 = Date.now();
  const offline = await waitFor(
    async () => (await call('GET', `/api/riders/${rider2Id}`, { token: rider2.token })).body.status === 'OFFLINE',
    100_000,
    5000,
  );
  check(
    'rider without pings for 60 s is OFFLINE',
    Boolean(offline),
    `after ${Math.round((Date.now() - t0) / 1000)} s without pings`,
  );
}

clearInterval(pinger);
console.log(`\n${failures === 0 ? 'ALL CHECKS PASSED' : `${failures} CHECK(S) FAILED`}`);
process.exit(failures);

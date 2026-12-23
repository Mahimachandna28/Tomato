// Read-only production audit: checks that write nothing to D1 (auth refusals,
// validation refusals, webhook forgeries, cross-customer access, docs, SSE
// replay of a finished order, CORS, frontend routes, read latency).
//
//   BASE_URL=https://... ADMIN_PASSWORD=... node scripts/audit-readonly.mjs
//
// Optional PAYMENT_WEBHOOK_SECRET (default whsec_aiopen_r2_test) signs the
// deliberately broken webhooks. Prints PASS/FAIL per check and samples as JSON.
import { createHmac } from 'node:crypto';

const BASE = (process.env.BASE_URL ?? 'https://tomato-live.mahimachandna28.workers.dev').replace(/\/$/, '');
const SECRET = process.env.PAYMENT_WEBHOOK_SECRET ?? 'whsec_aiopen_r2_test';
const results = [];
const samples = {};
const check = (name, ok, detail) => {
  results.push({ name, ok: !!ok, detail });
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? `  (${detail})` : ''}`);
};

async function req(method, path, { token, body, raw, headers = {} } = {}) {
  const h = { ...headers };
  if (token) h.authorization = `Bearer ${token}`;
  let b;
  if (raw !== undefined) b = raw;
  else if (body !== undefined) b = JSON.stringify(body);
  if (b !== undefined && !h['content-type']) h['content-type'] = 'application/json';
  const t0 = Date.now();
  const res = await fetch(BASE + path, { method, headers: h, body: b });
  const text = await res.text();
  let json = null;
  try {
    json = JSON.parse(text);
  } catch {
    /* not JSON */
  }
  return { status: res.status, body: json, text, headers: res.headers, ms: Date.now() - t0 };
}
const code = (r) => r.body?.error?.code;
const login = async (email, password) => (await req('POST', '/api/auth/login', { body: { email, password } })).body;
const pct = (xs, p) => {
  const s = [...xs].sort((a, b) => a - b);
  return s[Math.min(s.length - 1, Math.round((p / 100) * (s.length - 1)))];
};

// ---------------------------------------------------------------- docs, health
{
  const docs = await req('GET', '/docs');
  check('GET /docs serves Swagger UI', docs.status === 200 && /swagger/i.test(docs.text));
  const spec = await req('GET', '/openapi.json');
  const paths = Object.keys(spec.body?.paths ?? {});
  const required = [
    ['post', '/api/orders'],
    ['post', '/api/orders/{id}/status'],
    ['post', '/api/riders/{id}/location'],
    ['post', '/api/riders/{id}/offers/{offerId}/accept'],
    ['get', '/api/riders/{id}/offers'],
    ['get', '/api/orders/{id}'],
    ['get', '/api/orders/{id}/track'],
    ['post', '/api/support/ask'],
    ['post', '/api/payments/webhook'],
    ['post', '/api/eval/actors'],
  ];
  const missing = required.filter(([m, p]) => !spec.body?.paths?.[p]?.[m]).map(([m, p]) => `${m} ${p}`);
  check('OpenAPI documents all 10 evaluator APIs', missing.length === 0, missing.join(', ') || `${paths.length} paths`);
  const health = await req('GET', '/health');
  const ready = await req('GET', '/ready');
  check('/health 200', health.status === 200);
  check(
    '/ready 200 with D1 + coordinator + secrets ok',
    ready.status === 200 && ready.body?.status === 'ok',
    JSON.stringify(ready.body?.checks),
  );
  samples.ready = ready.body;
}

// ---------------------------------------------------------------- auth
const c1 = await login('customer1@tomato.local', 'Password123!');
const c2 = await login('customer2@tomato.local', 'Password123!');
const rest = await login('restaurant1@tomato.local', 'Password123!');
const rider = await login('rider1@tomato.local', 'Password123!');
const admin = process.env.ADMIN_PASSWORD ? await login('admin@tomato.local', process.env.ADMIN_PASSWORD) : null;
check(
  'login works for customer, restaurant, rider' + (admin ? ', admin' : ''),
  c1?.token && rest?.token && rider?.token && (!process.env.ADMIN_PASSWORD || admin?.token),
);
{
  const bad = await req('POST', '/api/auth/login', {
    body: { email: 'customer1@tomato.local', password: 'wrong-password' },
  });
  check('wrong password -> 401 INVALID_CREDENTIALS', bad.status === 401, `${bad.status} ${code(bad)}`);
  const none = await req('GET', '/api/orders');
  check('missing token -> 401', none.status === 401, `${none.status} ${code(none)}`);
  const garbage = await req('GET', '/api/orders', { token: 'not.a.jwt' });
  check(
    'malformed token -> 401 INVALID_TOKEN',
    garbage.status === 401 && code(garbage) === 'INVALID_TOKEN',
    code(garbage),
  );
  // alg=none token claiming admin
  const b64 = (o) => Buffer.from(JSON.stringify(o)).toString('base64url');
  const forgedNone = `${b64({ alg: 'none', typ: 'JWT' })}.${b64({ sub: 'x', role: 'admin', exp: 9999999999, iss: 'tomato-live' })}.`;
  const r1 = await req('GET', '/api/orders', { token: forgedNone });
  check('alg=none admin token -> 401', r1.status === 401, code(r1));
  // valid structure, wrong secret
  const head = b64({ alg: 'HS256', typ: 'JWT' });
  const payload = b64({ sub: 'x', role: 'admin', exp: Math.floor(Date.now() / 1000) + 600, iss: 'tomato-live' });
  const sig = createHmac('sha256', 'guessed-secret').update(`${head}.${payload}`).digest('base64url');
  const r2 = await req('GET', '/api/orders', { token: `${head}.${payload}.${sig}` });
  check(
    'token signed with a different secret -> 401 INVALID_TOKEN',
    r2.status === 401 && code(r2) === 'INVALID_TOKEN',
    code(r2),
  );
  // tampered payload on a real token (role escalation)
  const [h, , s] = c1.token.split('.');
  const esc = `${h}.${b64({ ...JSON.parse(Buffer.from(c1.token.split('.')[1], 'base64url')), role: 'admin' })}.${s}`;
  const r3 = await req('GET', '/api/riders/nearby?lat=28.61&lng=77.2', { token: esc });
  check('customer token edited to role=admin -> 401', r3.status === 401, code(r3));
  const noBearer = await req('GET', '/api/orders', { headers: { authorization: c1.token } });
  check('token without "Bearer" -> 401', noBearer.status === 401);
  samples.error_shape = garbage.body;
  check(
    'error body shape { success:false, error:{code,message} }',
    garbage.body?.success === false && typeof garbage.body?.error?.message === 'string',
  );
}

// ---------------------------------------------------------------- roles (refused before any write)
{
  const me = (t) => req('GET', '/api/auth/me', { token: t });
  const riderMe = (await me(rider.token)).body;
  const riderId = riderMe?.user?.actor_id ?? riderMe?.actor_id;
  const asCustomerOffers = await req('GET', `/api/riders/${riderId}/offers`, { token: c1.token });
  check(
    'customer -> GET rider offers -> 403',
    asCustomerOffers.status === 403,
    `${asCustomerOffers.status} ${code(asCustomerOffers)}`,
  );
  const riderCreates = await req('POST', '/api/orders', {
    token: rider.token,
    body: {},
    headers: { 'Idempotency-Key': 'audit-x' },
  });
  check(
    'rider -> POST /api/orders -> 403',
    riderCreates.status === 403,
    `${riderCreates.status} ${code(riderCreates)}`,
  );
  const custNearby = await req('GET', '/api/riders/nearby?lat=28.61&lng=77.2', { token: c1.token });
  check('customer -> admin nearby-riders -> 403', custNearby.status === 403, `${custNearby.status}`);
  const restLoc = await req('POST', `/api/riders/${riderId}/location`, {
    token: rest.token,
    body: { lat: 28.6, lng: 77.2 },
  });
  check('restaurant -> rider location -> 403', restLoc.status === 403, `${restLoc.status}`);
  const custEval = await req('POST', '/api/support/ask', {
    token: rider.token,
    body: { question: 'where is my order?' },
  });
  check('rider -> support ask (customer/admin only) -> 403', custEval.status === 403, `${custEval.status}`);
  // another rider's location: rider1 posting for a different rider id
  const otherRider = '00000000-0000-4000-8000-000000000000';
  const foreignLoc = await req('POST', `/api/riders/${otherRider}/location`, {
    token: rider.token,
    body: { lat: 28.6, lng: 77.2 },
  });
  check(
    "rider -> another rider's location -> 403",
    foreignLoc.status === 403,
    `${foreignLoc.status} ${code(foreignLoc)}`,
  );
  // validation (refused before writing)
  for (const [label, body] of [
    ['lat 200', { lat: 200, lng: 77.2 }],
    ['lng -181', { lat: 28.6, lng: -181 }],
    ['lat as string', { lat: 'north', lng: 77.2 }],
    ['missing lng', { lat: 28.6 }],
  ]) {
    const r = await req('POST', `/api/riders/${riderId}/location`, { token: rider.token, body });
    check(
      `invalid coordinates (${label}) -> 400 VALIDATION_ERROR`,
      r.status === 400 && code(r) === 'VALIDATION_ERROR',
      `${r.status} ${code(r)}`,
    );
  }
  const badJson = await req('POST', `/api/riders/${riderId}/location`, { token: rider.token, raw: '{"lat":' });
  check('malformed JSON -> 400', badJson.status === 400, `${badJson.status} ${code(badJson)}`);
  samples.validation_error = (
    await req('POST', `/api/riders/${riderId}/location`, { token: rider.token, body: { lat: 200, lng: 77.2 } })
  ).body;
}

// ---------------------------------------------------------------- data isolation
{
  const mine = await req('GET', '/api/orders?limit=5', { token: c1.token });
  const order = mine.body?.orders?.[0];
  check(
    'customer1 lists own orders',
    mine.status === 200 && Array.isArray(mine.body?.orders),
    `${mine.body?.orders?.length} orders`,
  );
  if (order) {
    const theirs = await req('GET', `/api/orders/${order.id}`, { token: c2.token });
    check(
      "customer2 -> customer1's order -> 403/404",
      [403, 404].includes(theirs.status),
      `${theirs.status} ${code(theirs)}`,
    );
    const track = await req('GET', `/api/orders/${order.id}/track?access_token=${c2.token}`);
    check("customer2 -> track customer1's order -> 403/404", [403, 404].includes(track.status), `${track.status}`);
    const list2 = await req('GET', '/api/orders?limit=100', { token: c2.token });
    check(
      "customer2's order list never contains customer1's orders",
      !(list2.body?.orders ?? []).some((o) => o.id === order.id),
    );
    samples.foreign_order = theirs.body;

    // ------------------------------------------------------------ SSE replay of a finished order (read-only)
    const delivered = (await req('GET', '/api/orders?limit=50', { token: c1.token })).body.orders.find(
      (o) => o.status === 'DELIVERED',
    );
    if (delivered) {
      const ac = new AbortController();
      const t = setTimeout(() => ac.abort(), 8000);
      const res = await fetch(`${BASE}/api/orders/${delivered.id}/track?access_token=${c1.token}`, {
        signal: ac.signal,
      }).catch((e) => e);
      let text = '';
      if (res.body) {
        try {
          for await (const chunk of res.body) text += Buffer.from(chunk).toString();
        } catch {
          /* aborted */
        }
      }
      clearTimeout(t);
      const events = [...text.matchAll(/^id: (\d+)\nevent: (\w+)/gm)].map((m) => ({ id: Number(m[1]), event: m[2] }));
      const kinds = [...text.matchAll(/^event: (\w+)/gm)].map((m) => m[1]);
      check(
        'SSE: 200 text/event-stream for the owner',
        res.status === 200 && /event-stream/.test(res.headers?.get('content-type') ?? ''),
      );
      check(
        'SSE: snapshot first, end last for a delivered order',
        kinds[0] === 'snapshot' && kinds.at(-1) === 'end',
        kinds.join(','),
      );
      const ids = events.map((e) => e.id);
      check(
        'SSE: event ids strictly increasing',
        ids.every((v, i) => i === 0 || v > ids[i - 1]),
        `${ids.length} ids`,
      );
      // reconnection with Last-Event-ID: only newer events are replayed
      if (ids.length > 2) {
        const mid = ids[Math.floor(ids.length / 2)];
        const res2 = await fetch(`${BASE}/api/orders/${delivered.id}/track?access_token=${c1.token}`, {
          headers: { 'Last-Event-ID': String(mid) },
        });
        const t2 = await res2.text();
        const ids2 = [...t2.matchAll(/^id: (\d+)$/gm)].map((m) => Number(m[1])).filter((x) => x !== 0);
        check(
          'SSE reconnect with Last-Event-ID replays only newer events',
          ids2.length > 0 && ids2.every((x) => x > mid),
          `after ${mid}: ${ids2.join(',')}`,
        );
      }
      samples.sse_event_kinds = kinds;
    }
  }
}

// ---------------------------------------------------------------- webhook security (all refused before any write)
{
  const body = JSON.stringify({
    id: `evt_audit_${Date.now()}`,
    type: 'payment.succeeded',
    created_at: new Date().toISOString(),
    data: { order_id: '00000000-0000-4000-8000-000000000001', amount: 100, currency: 'INR', payment_id: 'pay_audit' },
  });
  const ts = Math.floor(Date.now() / 1000);
  const sign = (t, b, secret = SECRET) => `t=${t},v1=${createHmac('sha256', secret).update(`${t}.${b}`).digest('hex')}`;
  const send = (headers, raw = body) => req('POST', '/api/payments/webhook', { raw, headers });
  // [label, headers, raw body, expected error code]
  const cases = [
    ['missing signature', {}, body, 'SIGNATURE_MISSING'],
    ['forged signature (wrong secret)', { 'X-Signature': sign(ts, body, 'whsec_wrong') }, body, 'INVALID_SIGNATURE'],
    [
      'modified body (signature of original)',
      { 'X-Signature': sign(ts, body) },
      body.replace('"amount":100', '"amount":1'),
      'INVALID_SIGNATURE',
    ],
    [
      'stale timestamp (10 min old, correctly signed)',
      { 'X-Signature': sign(ts - 600, body) },
      body,
      'TIMESTAMP_OUT_OF_TOLERANCE',
    ],
    [
      'future timestamp (10 min ahead, correctly signed)',
      { 'X-Signature': sign(ts + 600, body) },
      body,
      'TIMESTAMP_OUT_OF_TOLERANCE',
    ],
    ['malformed signature header', { 'X-Signature': 'sha256=deadbeef' }, body, 'SIGNATURE_MALFORMED'],
  ];
  for (const [label, headers, raw, expected] of cases) {
    const r = await send(headers, raw);
    check(`webhook ${label} -> 401 ${expected}`, r.status === 401 && code(r) === expected, `${r.status} ${code(r)}`);
    samples[`webhook_${label}`] = r.body;
  }
}

// ---------------------------------------------------------------- location reads (performance)
if (admin?.token) {
  const ms = [];
  let last;
  for (let i = 0; i < 20; i++) {
    last = await req('GET', '/api/riders/nearby?lat=28.6139&lng=77.209&radius_km=5&limit=10', { token: admin.token });
    ms.push(last.ms);
  }
  check(
    'nearest-rider query 200',
    last.status === 200,
    `p50 ${pct(ms, 50)} ms, p95 ${pct(ms, 95)} ms (client-observed, incl. network)`,
  );
  samples.nearby_latency_ms = { p50: pct(ms, 50), p95: pct(ms, 95), n: ms.length };
  const dists = (last.body?.riders ?? []).map((r) => r.distance_km);
  check(
    'nearest-rider results sorted by distance',
    dists.every((d, i) => i === 0 || d >= dists[i - 1]),
    dists.slice(0, 5).join(','),
  );
}

// ---------------------------------------------------------------- CORS + frontend routes
{
  const pre = await fetch(`${BASE}/api/orders`, {
    method: 'OPTIONS',
    headers: {
      origin: BASE,
      'access-control-request-method': 'POST',
      'access-control-request-headers': 'authorization,content-type',
    },
  });
  check('CORS preflight from the app origin allowed', pre.headers.get('access-control-allow-origin') === BASE);
  const evil = await fetch(`${BASE}/api/orders`, {
    method: 'OPTIONS',
    headers: { origin: 'https://evil.example', 'access-control-request-method': 'POST' },
  });
  check('CORS preflight from a foreign origin refused (no ACAO)', !evil.headers.get('access-control-allow-origin'));
  for (const p of [
    '/',
    '/customer',
    '/restaurant',
    '/rider',
    '/admin',
    '/assets/app.js',
    '/assets/app.css',
    '/assets/config.js',
    '/search',
    '/restaurant/spice-route',
  ]) {
    const r = await req('GET', p);
    check(`frontend ${p} -> 200`, r.status === 200, `${r.status}`);
  }
  const cfg = await req('GET', '/assets/config.js');
  check("frontend API base is same-origin (API_BASE = '')", /API_BASE\s*=\s*['"]{2}/.test(cfg.text));
}

const failed = results.filter((r) => !r.ok);
console.log(`\n${results.length - failed.length}/${results.length} checks passed`);
console.log('SAMPLES ' + JSON.stringify(samples));
process.exit(failed.length ? 1 : 0);

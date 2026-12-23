import { env } from 'cloudflare:workers';
import { describe, expect, it } from 'vitest';
import { customerSignup, restaurantSignup, riderSignup } from '../../web/src/lib/roles';
import { call, actors } from './helpers';

describe('auth', () => {
  const email = `cust-${crypto.randomUUID()}@test.local`;

  it('registers, logs in, and returns the profile; never returns the hash', async () => {
    const reg = await call('POST', '/api/auth/register', {
      body: { role: 'customer', email, password: 'Sup3rSecret!', name: 'Asha' },
    });
    expect(reg.status).toBe(201);
    expect(reg.body.token_type).toBe('Bearer');
    expect(reg.body.user).toMatchObject({ email, role: 'customer', name: 'Asha' });
    expect(reg.body.user.actor_id).toMatch(/[0-9a-f-]{36}/);
    expect(JSON.stringify(reg.body)).not.toContain('pbkdf2');

    const login = await call('POST', '/api/auth/login', { body: { email, password: 'Sup3rSecret!' } });
    expect(login.status).toBe(200);
    const me = await call('GET', '/api/auth/me', { token: login.body.token });
    expect(me.status).toBe(200);
    expect(me.body.user.email).toBe(email);
  });

  it('rejects duplicate emails, bad passwords and unknown users', async () => {
    expect(
      (
        await call('POST', '/api/auth/register', {
          body: { role: 'customer', email, password: 'Sup3rSecret!', name: 'A' },
        })
      ).body.error.code,
    ).toBe('EMAIL_TAKEN');
    const bad = await call('POST', '/api/auth/login', { body: { email, password: 'wrong-password' } });
    expect(bad.status).toBe(401);
    expect(bad.body.error.code).toBe('INVALID_CREDENTIALS');
    const none = await call('POST', '/api/auth/login', {
      body: { email: 'nobody@test.local', password: 'whatever12' },
    });
    expect(none.status).toBe(401);
    expect(none.body.error.code).toBe('INVALID_CREDENTIALS');
  });

  it('validates input with 400 VALIDATION_ERROR and malformed JSON with INVALID_JSON', async () => {
    const v = await call('POST', '/api/auth/register', {
      body: { role: 'customer', email: 'not-an-email', password: 'x' },
    });
    expect(v.status).toBe(400);
    expect(v.body.error.code).toBe('VALIDATION_ERROR');
    const j = await call('POST', '/api/auth/login', { raw: '{oops', headers: { 'Content-Type': 'application/json' } });
    expect(j.status).toBe(400);
    expect(j.body.error.code).toBe('INVALID_JSON');
  });

  it('rejects missing, malformed, tampered and wrong-role tokens', async () => {
    expect((await call('GET', '/api/auth/me')).status).toBe(401);
    const bad = await call('GET', '/api/auth/me', { token: 'abc.def.ghi' });
    expect(bad.status).toBe(401);
    expect(bad.body.error.code).toBe('INVALID_TOKEN');
    const a = await actors({ riders: 1, restaurants: 1, customers: 1 });
    const t = a.customers[0]!.token;
    const parts = t.split('.');
    const payload = JSON.parse(atob(parts[1]!.replace(/-/g, '+').replace(/_/g, '/')));
    payload.role = 'admin';
    const forged = [
      parts[0],
      btoa(JSON.stringify(payload)).replace(/=+$/, '').replace(/\+/g, '-').replace(/\//g, '_'),
      parts[2],
    ].join('.');
    expect((await call('GET', '/api/auth/me', { token: forged })).body.error.code).toBe('INVALID_TOKEN');
    // customer cannot use admin/rider endpoints
    const nearby = await call('GET', '/api/riders/nearby?lat=28.6&lng=77.2', { token: t });
    expect(nearby.status).toBe(403);
    const loc = await call('POST', `/api/riders/${a.riders[0]!.id}/location`, {
      token: t,
      body: { lat: 28.6, lng: 77.2 },
    });
    expect(loc.status).toBe(403);
  });

  it('unknown routes return 404 ROUTE_NOT_FOUND JSON', async () => {
    const r = await call('GET', '/api/nope');
    expect(r.status).toBe(404);
    expect(r.body.error.code).toBe('ROUTE_NOT_FOUND');
  });
});

describe('CORS', () => {
  it('allows only the configured origin and GET/POST', async () => {
    const pre = (origin: string) =>
      call('OPTIONS', '/api/orders', {
        headers: {
          Origin: origin,
          'Access-Control-Request-Method': 'POST',
          'Access-Control-Request-Headers': 'authorization,content-type,idempotency-key',
        },
      });
    const ok = await pre('https://tomato-live.mahimachandna28.workers.dev');
    expect(ok.status).toBe(204);
    expect(ok.headers.get('Access-Control-Allow-Origin')).toBe('https://tomato-live.mahimachandna28.workers.dev');
    expect(ok.headers.get('Access-Control-Allow-Methods')).toBe('GET,POST,OPTIONS');
    expect(ok.headers.get('Access-Control-Allow-Headers')).toContain('Idempotency-Key');
    const bad = await pre('https://evil.example');
    expect(bad.headers.get('Access-Control-Allow-Origin')).toBeNull();
    const get = await call('GET', '/health', { headers: { Origin: 'https://evil.example' } });
    expect(get.headers.get('Access-Control-Allow-Origin')).toBeNull();
  });
});

describe('public signup roles (exact web app payloads)', () => {
  const unique = () => `${crypto.randomUUID()}@signup.test`;
  const usersWith = async (email: string) =>
    (await env.DB.prepare('SELECT count(*) AS n FROM users WHERE email = ?').bind(email).first<{ n: number }>())!.n;

  it('storefront signup creates a customer, then login and /me carry that role', async () => {
    const email = unique();
    const body = customerSignup({
      name: 'Asha',
      email,
      password: 'Sup3rSecret!',
      phone: '9876543210',
      lat: 28.6315,
      lng: 77.2167,
    });
    expect(body.role).toBe('customer');
    const reg = await call('POST', '/api/auth/register', { body });
    expect(reg.status, JSON.stringify(reg.body)).toBe(201);
    expect(reg.body.user).toMatchObject({ email, role: 'customer' });
    const login = await call('POST', '/api/auth/login', { body: { email, password: 'Sup3rSecret!' } });
    expect(login.body.user.role).toBe('customer');
    const me = await call('GET', '/api/auth/me', { token: login.body.token });
    expect(me.body.user.role).toBe('customer');
  });

  it('restaurant and rider signups send and receive their exact roles', async () => {
    const restaurant = await call('POST', '/api/auth/register', {
      body: restaurantSignup({ name: 'Dosa Hut', email: unique(), password: 'Sup3rSecret!', lat: 28.61, lng: 77.21 }),
    });
    expect(restaurant.status, JSON.stringify(restaurant.body)).toBe(201);
    expect(restaurant.body.user.role).toBe('restaurant');
    const rider = await call('POST', '/api/auth/register', {
      body: riderSignup({ name: 'Ravi', email: unique(), password: 'Sup3rSecret!', capacity: 2 }),
    });
    expect(rider.status, JSON.stringify(rider.body)).toBe(201);
    expect(rider.body.user.role).toBe('rider');
  });

  it('refuses admin, unknown, wrongly cased and missing roles without creating a user', async () => {
    for (const role of ['admin', 'user', 'Customer', 'RIDER', undefined]) {
      const email = unique();
      const res = await call('POST', '/api/auth/register', {
        body: { role, name: 'Mallory', email, password: 'Sup3rSecret!' },
      });
      expect(res.status, String(role)).toBe(400);
      expect(res.body.error.code).toBe('VALIDATION_ERROR');
      expect(res.body.error.message).toContain("Expected 'customer' | 'restaurant' | 'rider'");
      expect(await usersWith(email)).toBe(0);
    }
  });
});

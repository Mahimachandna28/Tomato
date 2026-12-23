import { env } from 'cloudflare:workers';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { b64url } from '../src/auth/jwt';
import { providerList, safeNext } from '../src/auth/oauth';
import { NO_PASSWORD } from '../src/auth/password';
import { call as rawCall } from './helpers';

/**
 * Social sign-in. The test environment has fake Google and Microsoft client
 * credentials (vitest.config.mts); the providers' token endpoints are the only
 * stub. Everything else (state cookie, PKCE, ID token checks, accounts in D1,
 * the issued JWT) runs for real.
 */
const ORIGIN = 'https://tomato.test';
const GOOGLE_CLIENT = 'google-test-client.apps.googleusercontent.com';
const MS_CLIENT = '00000000-0000-4000-8000-00000000c1d0';
const MS_TENANT = '9188040d-6c67-4c5b-b112-36a304b66dad';
const enc = new TextEncoder();

// Each request from its own test address, so the shared auth rate limit (20/min per IP) does not trip.
let ipSeq = 0;
const call: typeof rawCall = (method, path, opts = {}) =>
  rawCall(method, path, {
    ...opts,
    headers: { 'cf-connecting-ip': `203.0.113.${(ipSeq++ % 250) + 1}`, ...(opts.headers ?? {}) },
  });

const unique = (p: string) => `${p}-${crypto.randomUUID().slice(0, 8)}@example.com`;
const idToken = (claims: Record<string, unknown>) =>
  `${b64url(enc.encode(JSON.stringify({ alg: 'RS256', typ: 'JWT' })))}.${b64url(enc.encode(JSON.stringify(claims)))}.sig`;

type TokenCall = { url: string; form: URLSearchParams };

/** Stubs the provider token endpoint; `claims(nonce)` builds the ID token it returns. */
function stubTokenEndpoint(claims: (nonce: string) => Record<string, unknown>, status = 200) {
  const real = globalThis.fetch;
  const calls: TokenCall[] = [];
  let nonce = '';
  vi.spyOn(globalThis, 'fetch').mockImplementation(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input instanceof Request ? input.url : input);
    if (url !== 'https://oauth2.googleapis.com/token' && !url.startsWith('https://login.microsoftonline.com/'))
      return real(input, init);
    calls.push({ url, form: new URLSearchParams(String(init?.body)) });
    if (status !== 200) return Response.json({ error: 'invalid_grant' }, { status });
    return Response.json({ access_token: 'at', token_type: 'Bearer', id_token: idToken(claims(nonce)) });
  });
  return { calls, setNonce: (n: string) => (nonce = n) };
}
afterEach(() => vi.restoreAllMocks());

/** Runs /start, returns the provider redirect, its query, and the state cookie. */
async function start(provider: 'google' | 'microsoft', next = '/orders') {
  const res = await call('GET', `/api/auth/oauth/${provider}/start?next=${encodeURIComponent(next)}`);
  expect(res.status).toBe(302);
  const location = new URL(res.headers.get('Location')!);
  const setCookie = res.headers.get('Set-Cookie')!;
  const cookie = setCookie.split(';')[0]!;
  return { location, q: location.searchParams, setCookie, cookie };
}

/** Full round trip: start, provider "consent", callback with the stubbed token endpoint. */
async function signIn(
  provider: 'google' | 'microsoft',
  claims: (nonce: string) => Record<string, unknown>,
  opts: { next?: string } = {},
) {
  const stub = stubTokenEndpoint(claims);
  const s = await start(provider, opts.next);
  stub.setNonce(s.q.get('nonce')!);
  const cb = await call(
    'GET',
    `/api/auth/oauth/${provider}/callback?code=auth-code-123&state=${encodeURIComponent(s.q.get('state')!)}`,
    { headers: { Cookie: s.cookie } },
  );
  expect(cb.status).toBe(302);
  const loc = new URL(cb.headers.get('Location')!);
  const frag = new URLSearchParams(loc.hash.slice(1));
  return { start: s, cb, loc, token: frag.get('token'), next: frag.get('next'), stub };
}

const google =
  (email: string, extra: Record<string, unknown> = {}) =>
  (nonce: string) => ({
    iss: 'https://accounts.google.com',
    aud: GOOGLE_CLIENT,
    sub: `g-${email}`,
    email,
    email_verified: true,
    name: 'Gita Google',
    nonce,
    exp: Math.floor(Date.now() / 1000) + 300,
    ...extra,
  });
const microsoft =
  (email: string | null, extra: Record<string, unknown> = {}) =>
  (nonce: string) => ({
    iss: `https://login.microsoftonline.com/${MS_TENANT}/v2.0`,
    tid: MS_TENANT,
    aud: MS_CLIENT,
    sub: `m-${email ?? crypto.randomUUID()}`,
    ...(email ? { email } : {}),
    preferred_username: email ?? 'not-an-email',
    name: 'Manu Microsoft',
    nonce,
    exp: Math.floor(Date.now() / 1000) + 300,
    ...extra,
  });

const me = async (token: string | null) => (await call('GET', '/api/auth/me', { token: token! })).body.user;
const usersByEmail = (email: string) =>
  env.DB.prepare('SELECT id, role, password_hash FROM users WHERE email = ?')
    .bind(email)
    .all<{ id: string; role: string; password_hash: string }>()
    .then((r) => r.results);

describe('social sign-in: start', () => {
  it('lists configured providers', async () => {
    const res = await call('GET', '/api/auth/oauth/providers');
    expect(res.body.providers).toEqual([
      { id: 'google', name: 'Google', enabled: true },
      { id: 'microsoft', name: 'Microsoft', enabled: true },
    ]);
    expect(providerList({} as never).every((p) => !p.enabled)).toBe(true);
  });

  it('redirects to Google with PKCE, state, nonce and a signed HttpOnly state cookie', async () => {
    const s = await start('google');
    expect(s.location.origin + s.location.pathname).toBe('https://accounts.google.com/o/oauth2/v2/auth');
    expect(s.q.get('client_id')).toBe(GOOGLE_CLIENT);
    expect(s.q.get('redirect_uri')).toBe(`${ORIGIN}/api/auth/oauth/google/callback`);
    expect(s.q.get('response_type')).toBe('code');
    expect(s.q.get('scope')).toBe('openid email profile');
    expect(s.q.get('code_challenge_method')).toBe('S256');
    expect(s.q.get('code_challenge')).toMatch(/^[\w-]{43}$/);
    expect(s.q.get('state')).toMatch(/^[\w-]{43}$/);
    expect(s.q.get('nonce')).toMatch(/^[\w-]{43}$/);
    expect(s.q.get('client_secret')).toBeNull();
    expect(s.setCookie).toMatch(/HttpOnly/);
    expect(s.setCookie).toMatch(/Secure/);
    expect(s.setCookie).toMatch(/SameSite=Lax/);
    expect(s.setCookie).toMatch(/Path=\/api\/auth\/oauth/);
  });

  it('redirects to Microsoft (common tenant)', async () => {
    const s = await start('microsoft');
    expect(s.location.origin + s.location.pathname).toBe(
      'https://login.microsoftonline.com/common/oauth2/v2.0/authorize',
    );
    expect(s.q.get('client_id')).toBe(MS_CLIENT);
  });

  it('unknown providers go back to login with an error', async () => {
    const res = await call('GET', '/api/auth/oauth/facebook/start');
    expect(res.status).toBe(302);
    expect(res.headers.get('Location')).toBe(`${ORIGIN}/login?oauth_error=OAUTH_UNKNOWN_PROVIDER`);
  });

  it('only keeps same-site return paths', () => {
    expect(safeNext('/orders/1?x=2')).toBe('/orders/1?x=2');
    for (const bad of ['//evil.example', 'https://evil.example', '/\\evil.example', 'orders', '', null]) {
      expect(safeNext(bad)).toBe('/');
    }
  });
});

describe('social sign-in: new accounts are customers', () => {
  it('Google: creates a customer with no password, then signs the same account in again', async () => {
    const email = unique('gita');
    const r = await signIn('google', google(email), { next: '/orders' });
    expect(r.loc.origin + r.loc.pathname).toBe(`${ORIGIN}/auth/callback`);
    expect(r.next).toBe('/orders');
    const user = await me(r.token);
    expect(user).toMatchObject({ email, role: 'customer', name: 'Gita Google' });
    expect(user.actor_id).toMatch(/[0-9a-f-]{36}/);
    const rows = await usersByEmail(email);
    expect(rows).toHaveLength(1);
    expect(rows[0]!.password_hash).toBe(NO_PASSWORD);

    // the token exchange used the code, PKCE verifier, secret and the same redirect URI
    const form = r.stub.calls[0]!.form;
    expect(form.get('grant_type')).toBe('authorization_code');
    expect(form.get('code')).toBe('auth-code-123');
    expect(form.get('client_secret')).toBe('google-test-secret');
    expect(form.get('redirect_uri')).toBe(`${ORIGIN}/api/auth/oauth/google/callback`);
    const challenge = b64url(await crypto.subtle.digest('SHA-256', enc.encode(form.get('code_verifier')!)));
    expect(challenge).toBe(r.start.q.get('code_challenge'));
    // the state cookie is cleared
    expect(r.cb.headers.get('Set-Cookie')).toMatch(/tomato_oauth=;.*Max-Age=0/);

    vi.restoreAllMocks();
    const again = await signIn('google', google(email));
    expect((await me(again.token)).id).toBe(user.id);
    expect(await usersByEmail(email)).toHaveLength(1);
  });

  it('Microsoft: creates a customer, using preferred_username when there is no email claim', async () => {
    const email = unique('manu');
    const r = await signIn('microsoft', microsoft(null, { preferred_username: email }));
    expect(await me(r.token)).toMatchObject({ email, role: 'customer', name: 'Manu Microsoft' });
  });

  it('a social-only account cannot sign in with a password', async () => {
    const email = unique('nopw');
    await signIn('google', google(email));
    for (const password of ['', 'disabled$token-only', 'Password123!']) {
      const res = await call('POST', '/api/auth/login', { body: { email, password } });
      expect(res.status).not.toBe(200);
    }
  });

  it('a social account without a usable email is refused', async () => {
    const r = await signIn('microsoft', microsoft(null));
    expect(r.cb.headers.get('Location')).toBe(`${ORIGIN}/login?oauth_error=OAUTH_EMAIL_MISSING`);
  });
});

describe('social sign-in: existing emails', () => {
  const register = (role: 'customer' | 'restaurant' | 'rider', email: string) =>
    call('POST', '/api/auth/register', {
      body: { role, email, name: 'Existing', password: 'Sup3rSecret!', lat: 28.61, lng: 77.21 },
    });

  it('links a Google-verified email to the existing customer account (same user, password still works)', async () => {
    const email = unique('link');
    const reg = await register('customer', email);
    expect(reg.status).toBe(201);
    const r = await signIn('google', google(email));
    expect((await me(r.token)).id).toBe(reg.body.user.id);
    expect((await call('POST', '/api/auth/login', { body: { email, password: 'Sup3rSecret!' } })).status).toBe(200);
  });

  it('never links to restaurant or rider accounts, or without a verified email', async () => {
    for (const role of ['restaurant', 'rider'] as const) {
      const email = unique(role);
      expect((await register(role, email)).status).toBe(201);
      const r = await signIn('google', google(email));
      expect(r.cb.headers.get('Location')).toBe(`${ORIGIN}/login?oauth_error=OAUTH_EMAIL_IN_USE`);
      vi.restoreAllMocks();
    }
    const email = unique('unverified');
    await register('customer', email);
    const r = await signIn('google', google(email, { email_verified: false }));
    expect(r.cb.headers.get('Location')).toBe(`${ORIGIN}/login?oauth_error=OAUTH_EMAIL_IN_USE`);
    vi.restoreAllMocks();
    // Microsoft gives no verified-email claim: never links
    const ms = unique('mslink');
    await register('customer', ms);
    const m = await signIn('microsoft', microsoft(ms));
    expect(m.cb.headers.get('Location')).toBe(`${ORIGIN}/login?oauth_error=OAUTH_EMAIL_IN_USE`);
  });

  it('never signs in to the admin account, even with a Google-verified email', async () => {
    const email = unique('admin');
    await env.DB.prepare(
      "INSERT INTO users (id, email, password_hash, role, name, created_at, updated_at) VALUES (?, ?, 'disabled$token-only', 'admin', 'OAuth Test Admin', 0, 0)",
    )
      .bind(crypto.randomUUID(), email)
      .run();
    const r = await signIn('google', google(email));
    expect(r.cb.headers.get('Location')).toBe(`${ORIGIN}/login?oauth_error=OAUTH_EMAIL_IN_USE`);
    expect(await usersByEmail(email)).toEqual([expect.objectContaining({ role: 'admin' })]);
  });
});

describe('social sign-in: callback security', () => {
  const callback = (provider: string, query: string, cookie?: string) =>
    call('GET', `/api/auth/oauth/${provider}/callback?${query}`, cookie ? { headers: { Cookie: cookie } } : {});
  const errorOf = (res: { headers: Headers }) => new URL(res.headers.get('Location')!).searchParams.get('oauth_error');

  it('refuses a missing, tampered or mismatched state without calling the provider', async () => {
    const stub = stubTokenEndpoint(google(unique('x')));
    const s = await start('google');
    const state = encodeURIComponent(s.q.get('state')!);
    expect(errorOf(await callback('google', `code=c&state=${state}`))).toBe('OAUTH_STATE_MISMATCH');
    expect(errorOf(await callback('google', 'code=c&state=other', s.cookie))).toBe('OAUTH_STATE_MISMATCH');
    const tampered = s.cookie.replace(/.$/, (ch) => (ch === 'A' ? 'B' : 'A'));
    expect(errorOf(await callback('google', `code=c&state=${state}`, tampered))).toBe('OAUTH_STATE_MISMATCH');
    // a Google state cookie cannot be replayed on the Microsoft callback
    expect(errorOf(await callback('microsoft', `code=c&state=${state}`, s.cookie))).toBe('OAUTH_STATE_MISMATCH');
    expect(stub.calls).toHaveLength(0);
  });

  it('maps a cancelled consent to OAUTH_CANCELLED', async () => {
    const s = await start('google');
    const res = await callback(
      'google',
      `error=access_denied&state=${encodeURIComponent(s.q.get('state')!)}`,
      s.cookie,
    );
    expect(errorOf(res)).toBe('OAUTH_CANCELLED');
  });

  it('rejects ID tokens with the wrong audience, issuer, nonce or expiry, and failed exchanges', async () => {
    const cases: [string, (n: string) => Record<string, unknown>][] = [
      ['audience', (n) => google(unique('a'), { aud: 'someone-else' })(n)],
      ['issuer', (n) => google(unique('i'), { iss: 'https://evil.example' })(n)],
      ['nonce', (n) => google(unique('n'))(`${n}x`)],
      ['expiry', (n) => google(unique('e'), { exp: Math.floor(Date.now() / 1000) - 3600 })(n)],
      ['microsoft tenant', (n) => microsoft(unique('t'), { tid: '11111111-1111-4111-8111-111111111111' })(n)],
    ];
    for (const [name, claims] of cases) {
      const provider = name.startsWith('microsoft') ? 'microsoft' : 'google';
      const r = await signIn(provider, claims);
      expect(errorOf(r.cb), name).toBe('OAUTH_INVALID_TOKEN');
      vi.restoreAllMocks();
    }
    const stub = stubTokenEndpoint(google(unique('f')), 400);
    const s = await start('google');
    stub.setNonce(s.q.get('nonce')!);
    const res = await callback('google', `code=c&state=${encodeURIComponent(s.q.get('state')!)}`, s.cookie);
    expect(errorOf(res)).toBe('OAUTH_EXCHANGE_FAILED');
  });
});

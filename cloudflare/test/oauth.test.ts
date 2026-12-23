import { env } from 'cloudflare:workers';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { b64url } from '../src/auth/jwt';
import { clearJwksCache, MSA_TENANT, providerList, safeNext } from '../src/auth/oauth';
import { NO_PASSWORD } from '../src/auth/password';
import { call as rawCall } from './helpers';

/**
 * Social sign-in. The test environment has fake Google and Microsoft client
 * credentials (vitest.config.mts). Only the providers' HTTP endpoints are
 * stubbed (token exchange and published signing keys); ID tokens are really
 * RS256-signed with a test key, and everything else (state cookie, PKCE,
 * single-use state, signature and claim checks, accounts in D1, the issued
 * Tomato JWT) runs for real.
 */
const ORIGIN = 'https://tomato.test';
const GOOGLE_CLIENT = 'google-test-client.apps.googleusercontent.com';
const MS_CLIENT = '00000000-0000-4000-8000-00000000c1d0';
const ORG_TENANT = '11111111-2222-4333-8444-555555555555';
const enc = new TextEncoder();
const GOOGLE_JWKS = 'https://www.googleapis.com/oauth2/v3/certs';
const MS_JWKS = 'https://login.microsoftonline.com/common/discovery/v2.0/keys';

// Each request from its own test address, so the shared auth rate limit (20/min per IP) does not trip.
let ipSeq = 0;
const call: typeof rawCall = (method, path, opts = {}) =>
  rawCall(method, path, {
    ...opts,
    headers: { 'cf-connecting-ip': `203.0.113.${(ipSeq++ % 250) + 1}`, ...(opts.headers ?? {}) },
  });

// ---------------------------------------------------------------- signing keys
type KeyPair = { privateKey: CryptoKey; jwk: JsonWebKey & { kid: string } };
let provider: KeyPair; // published by the stubbed JWKS endpoints
let attacker: KeyPair; // not published
async function keyPair(kid: string): Promise<KeyPair> {
  const k = (await crypto.subtle.generateKey(
    { name: 'RSASSA-PKCS1-v1_5', modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: 'SHA-256' },
    true,
    ['sign', 'verify'],
  )) as CryptoKeyPair;
  const pub = (await crypto.subtle.exportKey('jwk', k.publicKey)) as JsonWebKey;
  return { privateKey: k.privateKey, jwk: { kty: 'RSA', n: pub.n, e: pub.e, kid } };
}
beforeAll(async () => {
  provider = await keyPair('provider-key-1');
  attacker = await keyPair('provider-key-1'); // same kid, different key
});

async function idToken(
  claims: Record<string, unknown>,
  opts: { key?: KeyPair; alg?: string; kid?: string } = {},
): Promise<string> {
  const key = opts.key ?? provider;
  const head = b64url(
    enc.encode(JSON.stringify({ alg: opts.alg ?? 'RS256', kid: opts.kid ?? key.jwk.kid, typ: 'JWT' })),
  );
  const body = b64url(enc.encode(JSON.stringify(claims)));
  if (opts.alg === 'none') return `${head}.${body}.`;
  const sig = await crypto.subtle.sign('RSASSA-PKCS1-v1_5', key.privateKey, enc.encode(`${head}.${body}`));
  return `${head}.${body}.${b64url(sig)}`;
}

type Claims = (nonce: string) => Record<string, unknown>;
type TokenOpts = { key?: KeyPair; alg?: string; kid?: string; status?: number; error?: string };

/** Stubs the providers' token and JWKS endpoints; `claims(nonce)` builds the ID token. */
function stubProvider(claims: Claims, opts: TokenOpts = {}) {
  const real = globalThis.fetch;
  const calls: { url: string; form: URLSearchParams }[] = [];
  let nonce = '';
  vi.spyOn(globalThis, 'fetch').mockImplementation(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input instanceof Request ? input.url : input);
    if (url === GOOGLE_JWKS || url === MS_JWKS) return Response.json({ keys: [provider.jwk] });
    if (url !== 'https://oauth2.googleapis.com/token' && !url.startsWith('https://login.microsoftonline.com/'))
      return real(input, init);
    calls.push({ url, form: new URLSearchParams(String(init?.body)) });
    if (opts.status) return Response.json({ error: opts.error ?? 'invalid_grant' }, { status: opts.status });
    return Response.json({ access_token: 'at', token_type: 'Bearer', id_token: await idToken(claims(nonce), opts) });
  });
  return { calls, setNonce: (n: string) => (nonce = n) };
}
afterEach(() => {
  vi.restoreAllMocks();
  clearJwksCache();
});

/** Runs /start, returns the provider redirect, its query, and the state cookie. */
async function start(p: 'google' | 'microsoft', next = '/orders') {
  const res = await call('GET', `/api/auth/oauth/${p}/start?next=${encodeURIComponent(next)}`);
  expect(res.status).toBe(302);
  const location = new URL(res.headers.get('Location')!);
  const setCookie = res.headers.get('Set-Cookie')!;
  return { location, q: location.searchParams, setCookie, cookie: setCookie.split(';')[0]! };
}
const callback = (p: string, query: string, cookie?: string) =>
  call('GET', `/api/auth/oauth/${p}/callback?${query}`, cookie ? { headers: { Cookie: cookie } } : {});
const errorOf = (res: { headers: Headers }) => new URL(res.headers.get('Location')!).searchParams.get('oauth_error');

/** Full round trip: start, provider "consent", callback with the stubbed provider. */
async function signIn(p: 'google' | 'microsoft', claims: Claims, opts: TokenOpts & { next?: string } = {}) {
  const stub = stubProvider(claims, opts);
  const s = await start(p, opts.next);
  stub.setNonce(s.q.get('nonce')!);
  const cb = await callback(p, `code=auth-code-123&state=${encodeURIComponent(s.q.get('state')!)}`, s.cookie);
  expect(cb.status).toBe(302);
  const loc = new URL(cb.headers.get('Location')!);
  const frag = new URLSearchParams(loc.hash.slice(1));
  return { start: s, cb, loc, token: frag.get('token'), next: frag.get('next'), stub, error: errorOf(cb) };
}

const unique = (p: string) => `${p}-${crypto.randomUUID().slice(0, 8)}@example.com`;
const exp = () => Math.floor(Date.now() / 1000) + 300;
const google =
  (email: string, extra: Record<string, unknown> = {}): Claims =>
  (nonce) => ({
    iss: 'https://accounts.google.com',
    aud: GOOGLE_CLIENT,
    sub: `g-${email}`,
    email,
    email_verified: true,
    name: 'Gita Google',
    nonce,
    iat: Math.floor(Date.now() / 1000),
    exp: exp(),
    ...extra,
  });
/** Personal Microsoft account (consumer tenant: email verified by Microsoft). */
const msPersonal =
  (email: string, extra: Record<string, unknown> = {}): Claims =>
  (nonce) => ({
    iss: `https://login.microsoftonline.com/${MSA_TENANT}/v2.0`,
    tid: MSA_TENANT,
    aud: MS_CLIENT,
    sub: `m-${email}`,
    email,
    preferred_username: email,
    name: 'Manu Microsoft',
    nonce,
    exp: exp(),
    ...extra,
  });
/** Work/school account in a directory; verified only with xms_edov. */
const msWork =
  (email: string, extra: Record<string, unknown> = {}): Claims =>
  (nonce) => ({
    iss: `https://login.microsoftonline.com/${ORG_TENANT}/v2.0`,
    tid: ORG_TENANT,
    aud: MS_CLIENT,
    sub: `w-${email}`,
    email,
    preferred_username: email,
    name: 'Wren Work',
    nonce,
    exp: exp(),
    ...extra,
  });

const me = async (token: string | null) => (await call('GET', '/api/auth/me', { token: token! })).body.user;
const usersByEmail = (email: string) =>
  env.DB.prepare('SELECT id, role, password_hash FROM users WHERE email = ?')
    .bind(email)
    .all<{ id: string; role: string; password_hash: string }>()
    .then((r) => r.results);
const register = (role: 'customer' | 'restaurant' | 'rider', email: string) =>
  call('POST', '/api/auth/register', {
    body: { role, email, name: 'Existing', password: 'Sup3rSecret!', lat: 28.61, lng: 77.21 },
  });

describe('social sign-in: start', () => {
  it('lists configured providers', async () => {
    const res = await call('GET', '/api/auth/oauth/providers');
    expect(res.body.providers).toEqual([
      { id: 'google', name: 'Google', enabled: true },
      { id: 'microsoft', name: 'Microsoft', enabled: true },
    ]);
    expect(providerList({} as never).every((p) => !p.enabled)).toBe(true);
  });

  it('redirects to Google with PKCE, state, nonce, basic scopes and a signed HttpOnly state cookie', async () => {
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
    expect(s.setCookie).toMatch(/Max-Age=600/);
  });

  it('redirects to Microsoft (common tenant: personal and work/school accounts)', async () => {
    const s = await start('microsoft');
    expect(s.location.origin + s.location.pathname).toBe(
      'https://login.microsoftonline.com/common/oauth2/v2.0/authorize',
    );
    expect(s.q.get('client_id')).toBe(MS_CLIENT);
    expect(s.q.get('redirect_uri')).toBe(`${ORIGIN}/api/auth/oauth/microsoft/callback`);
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

describe('social sign-up and login', () => {
  it('Google: signup creates a customer with no password; login returns the same account', async () => {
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

    // the exchange used the code, PKCE verifier, secret and exactly the redirect URI sent to /authorize
    const form = r.stub.calls[0]!.form;
    expect(form.get('grant_type')).toBe('authorization_code');
    expect(form.get('code')).toBe('auth-code-123');
    expect(form.get('client_secret')).toBe('google-test-secret');
    expect(form.get('redirect_uri')).toBe(r.start.q.get('redirect_uri'));
    const challenge = b64url(await crypto.subtle.digest('SHA-256', enc.encode(form.get('code_verifier')!)));
    expect(challenge).toBe(r.start.q.get('code_challenge'));
    expect(r.cb.headers.get('Set-Cookie')).toMatch(/tomato_oauth=;.*Max-Age=0/);

    vi.restoreAllMocks();
    const again = await signIn('google', google(email));
    expect((await me(again.token)).id).toBe(user.id);
    expect(await usersByEmail(email)).toHaveLength(1);
  });

  it('Microsoft personal account: signup creates a customer; login returns the same account', async () => {
    const email = unique('manu');
    const r = await signIn('microsoft', msPersonal(email));
    const user = await me(r.token);
    expect(user).toMatchObject({ email, role: 'customer', name: 'Manu Microsoft' });
    vi.restoreAllMocks();
    const again = await signIn('microsoft', msPersonal(email));
    expect((await me(again.token)).id).toBe(user.id);
  });

  it('Microsoft work/school account: signup with a domain-verified email (xms_edov)', async () => {
    const email = unique('wren');
    const r = await signIn('microsoft', msWork(email, { xms_edov: true }));
    expect(await me(r.token)).toMatchObject({ email, role: 'customer' });
  });

  it('the issued token is a normal Tomato JWT with customer rights only', async () => {
    const r = await signIn('google', google(unique('rights')));
    expect((await call('GET', '/api/me/addresses', { token: r.token! })).status).toBe(200);
    for (const path of ['/api/riders/nearby?lat=28.6&lng=77.2', '/api/partner/menu', '/api/partner/stats']) {
      expect((await call('GET', path, { token: r.token! })).status, path).toBe(403);
    }
  });

  it('a social-only account cannot sign in with a password', async () => {
    const email = unique('nopw');
    await signIn('google', google(email));
    for (const password of ['', 'disabled$token-only', 'Password123!']) {
      const res = await call('POST', '/api/auth/login', { body: { email, password } });
      expect(res.status).not.toBe(200);
    }
  });
});

describe('verified email and existing accounts', () => {
  it('refuses unverified emails and creates nothing', async () => {
    const cases: ['google' | 'microsoft', Claims, string][] = [
      ['google', google(unique('unv-g'), { email_verified: false }), 'google unverified'],
      ['google', google(unique('unv-g2'), { email_verified: undefined }), 'google no claim'],
      ['microsoft', msWork(unique('unv-w')), 'work account without xms_edov'],
      ['microsoft', msWork(unique('unv-w2'), { xms_edov: false }), 'work account xms_edov false'],
    ];
    for (const [p, claims, name] of cases) {
      const r = await signIn(p, claims);
      expect(r.error, name).toBe('OAUTH_EMAIL_UNVERIFIED');
      expect(r.token, name).toBeNull();
      vi.restoreAllMocks();
    }
    expect(
      (await env.DB.prepare("SELECT COUNT(*) AS n FROM users WHERE email LIKE 'unv-%'").first<{ n: number }>())!.n,
    ).toBe(0);
  });

  it('refuses an account without an email', async () => {
    const r = await signIn('microsoft', msPersonal(unique('x'), { email: undefined, preferred_username: 'no-email' }));
    expect(r.error).toBe('OAUTH_EMAIL_MISSING');
  });

  it('links a verified email to the existing customer: same user, no duplicate, password still works', async () => {
    for (const [p, claims] of [
      ['google', google],
      ['microsoft', msPersonal],
    ] as const) {
      const email = unique(`link-${p}`);
      const reg = await register('customer', email);
      expect(reg.status).toBe(201);
      const r = await signIn(p, claims(email));
      expect((await me(r.token)).id).toBe(reg.body.user.id);
      expect(await usersByEmail(email)).toHaveLength(1);
      expect((await call('POST', '/api/auth/login', { body: { email, password: 'Sup3rSecret!' } })).status).toBe(200);
      vi.restoreAllMocks();
    }
  });

  it('never takes over restaurant, rider or admin accounts, and never changes their role', async () => {
    for (const role of ['restaurant', 'rider'] as const) {
      const email = unique(role);
      expect((await register(role, email)).status).toBe(201);
      const r = await signIn('google', google(email));
      expect(r.error).toBe('OAUTH_EMAIL_IN_USE');
      expect(await usersByEmail(email)).toEqual([expect.objectContaining({ role })]);
      vi.restoreAllMocks();
    }
    const admin = unique('admin');
    await env.DB.prepare(
      "INSERT INTO users (id, email, password_hash, role, name, created_at, updated_at) VALUES (?, ?, 'disabled$token-only', 'admin', 'OAuth Test Admin', 0, 0)",
    )
      .bind(crypto.randomUUID(), admin)
      .run();
    const r = await signIn('microsoft', msPersonal(admin));
    expect(r.error).toBe('OAUTH_EMAIL_IN_USE');
    expect(await usersByEmail(admin)).toEqual([expect.objectContaining({ role: 'admin' })]);
    const links = await env.DB.prepare(
      "SELECT COUNT(*) AS n FROM user_identities i JOIN users u ON u.id = i.user_id WHERE u.role != 'customer'",
    ).first<{ n: number }>();
    expect(links!.n).toBe(0);
  });
});

describe('callback security', () => {
  it('refuses a missing, tampered or mismatched state without calling the provider', async () => {
    const stub = stubProvider(google(unique('x')));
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

  it('a state is single use: replaying a completed callback is refused', async () => {
    const r = await signIn('google', google(unique('replay')));
    expect(r.token).toBeTruthy();
    const replay = await callback(
      'google',
      `code=auth-code-123&state=${encodeURIComponent(r.start.q.get('state')!)}`,
      r.start.cookie,
    );
    expect(errorOf(replay)).toBe('OAUTH_STATE_REUSED');
    expect(r.stub.calls).toHaveLength(1);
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

  it('a redirect URI the provider rejects (redirect_uri_mismatch / invalid_grant) signs nobody in', async () => {
    const email = unique('redirect');
    const r = await signIn('google', google(email), { status: 400, error: 'redirect_uri_mismatch' });
    expect(r.error).toBe('OAUTH_EXCHANGE_FAILED');
    expect(await usersByEmail(email)).toHaveLength(0);
  });

  it('rejects forged, unsigned, wrong-audience, wrong-issuer, wrong-nonce and expired ID tokens', async () => {
    const cases: [string, 'google' | 'microsoft', Claims, TokenOpts][] = [
      ['signed by another key', 'google', google(unique('s')), { key: attacker }],
      ['unknown key id', 'google', google(unique('k')), { kid: 'nope' }],
      ['alg none', 'google', google(unique('n0')), { alg: 'none' }],
      ['alg HS256', 'google', google(unique('h')), { alg: 'HS256' }],
      ['audience', 'google', (n) => google(unique('a'), { aud: 'someone-else' })(n), {}],
      ['issuer', 'google', (n) => google(unique('i'), { iss: 'https://evil.example' })(n), {}],
      ['nonce', 'google', (n) => google(unique('n'))(`${n}x`), {}],
      ['expired', 'google', (n) => google(unique('e'), { exp: Math.floor(Date.now() / 1000) - 3600 })(n), {}],
      [
        'issued in the future',
        'google',
        (n) => google(unique('f'), { iat: Math.floor(Date.now() / 1000) + 3600 })(n),
        {},
      ],
      ['microsoft issuer/tenant mismatch', 'microsoft', (n) => msPersonal(unique('t'), { tid: ORG_TENANT })(n), {}],
    ];
    for (const [name, p, claims, opts] of cases) {
      const r = await signIn(p, claims, opts);
      expect(r.error, name).toBe('OAUTH_INVALID_TOKEN');
      expect(r.token, name).toBeNull();
      vi.restoreAllMocks();
      clearJwksCache();
    }
  });
});

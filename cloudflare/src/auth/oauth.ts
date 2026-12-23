// Social sign-in with Google and Microsoft (OpenID Connect, authorization code
// flow with PKCE). The browser only ever talks to the provider and to this
// Worker; client secrets stay in Worker secrets.
//
// Account rules:
// - A known (provider, subject) signs in to the user it is linked to.
// - A new social account becomes a **customer** (never restaurant, rider or admin).
// - An account is only created or linked when the provider vouches that the
//   email is verified (Google `email_verified`; Microsoft personal accounts, or
//   `xms_edov` for work/school accounts). Otherwise: OAUTH_EMAIL_UNVERIFIED.
// - If the email already belongs to a TOMATO account, the social account is
//   linked only when that account is a customer. Otherwise sign-in is refused
//   (OAUTH_EMAIL_IN_USE), so a social login can never take over a restaurant,
//   rider or admin account, or gain those roles.
import type { Config, Env } from '../env';
import { AppError } from '../http/errors';
import { dbNow, isUniqueViolation, uuid } from '../lib/db';
import { b64url, b64urlDecode } from './jwt';
import { NO_PASSWORD } from './password';
import { issue, USER_SQL, type UserRow } from './service';

export const PROVIDERS = ['google', 'microsoft'] as const;
export type ProviderId = (typeof PROVIDERS)[number];

interface ProviderConfig {
  id: ProviderId;
  name: string;
  clientId: string;
  clientSecret: string;
  authorizeUrl: string;
  tokenUrl: string;
  /** Provider signing keys (JWKS) for the ID token signature. */
  jwksUrl: string;
  /** Checks the ID token issuer (and tenant for Microsoft). */
  issuerOk(iss: unknown, claims: Record<string, unknown>): boolean;
  /** The account's email, only if the provider vouches that it is verified; otherwise null. */
  verifiedEmail(claims: Record<string, unknown>): string | null;
  /** The account's email as given (verified or not), for error reporting only. */
  email(claims: Record<string, unknown>): string | null;
}

const str = (v: unknown): string | undefined => (typeof v === 'string' && v.trim() !== '' ? v.trim() : undefined);
const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const asEmail = (v: unknown): string | null => {
  const s = str(v)?.toLowerCase();
  return s && s.length <= 254 && EMAIL.test(s) ? s : null;
};

/** Tenant id of personal Microsoft accounts (Outlook.com, Hotmail, Live). */
export const MSA_TENANT = '9188040d-6c67-4c5b-b112-36a304b66dad';

export function providerConfig(env: Env, id: ProviderId): ProviderConfig | null {
  if (id === 'google') {
    const clientId = str(env.GOOGLE_CLIENT_ID);
    const clientSecret = str(env.GOOGLE_CLIENT_SECRET);
    if (!clientId || !clientSecret) return null;
    return {
      id,
      name: 'Google',
      clientId,
      clientSecret,
      authorizeUrl: 'https://accounts.google.com/o/oauth2/v2/auth',
      tokenUrl: 'https://oauth2.googleapis.com/token',
      jwksUrl: 'https://www.googleapis.com/oauth2/v3/certs',
      issuerOk: (iss) => iss === 'https://accounts.google.com' || iss === 'accounts.google.com',
      verifiedEmail: (c) => (c.email_verified === true || c.email_verified === 'true' ? asEmail(c.email) : null),
      email: (c) => asEmail(c.email),
    };
  }
  const clientId = str(env.MICROSOFT_CLIENT_ID);
  const clientSecret = str(env.MICROSOFT_CLIENT_SECRET);
  if (!clientId || !clientSecret) return null;
  // 'common' accepts work/school and personal accounts; a tenant id pins one directory.
  const tenant = str(env.MICROSOFT_TENANT) ?? 'common';
  const multi = ['common', 'organizations', 'consumers'].includes(tenant);
  return {
    id,
    name: 'Microsoft',
    clientId,
    clientSecret,
    authorizeUrl: `https://login.microsoftonline.com/${encodeURIComponent(tenant)}/oauth2/v2.0/authorize`,
    tokenUrl: `https://login.microsoftonline.com/${encodeURIComponent(tenant)}/oauth2/v2.0/token`,
    jwksUrl: `https://login.microsoftonline.com/${encodeURIComponent(tenant)}/discovery/v2.0/keys`,
    issuerOk: (iss, c) => {
      const m =
        typeof iss === 'string' ? /^https:\/\/login\.microsoftonline\.com\/([0-9a-f-]{36})\/v2\.0$/.exec(iss) : null;
      if (!m || c.tid !== m[1]) return false;
      return multi || m[1] === tenant;
    },
    // Personal Microsoft accounts (consumer tenant): the sign-in email is verified by
    // Microsoft. Work/school accounts: only when the token carries xms_edov=true
    // (optional claim: the email's domain is verified by the directory's owner).
    verifiedEmail: (c) => {
      const email = asEmail(c.email) ?? (c.tid === MSA_TENANT ? asEmail(c.preferred_username) : null);
      const verified = c.tid === MSA_TENANT || c.xms_edov === true || c.xms_edov === 'true' || c.xms_edov === '1';
      return verified ? email : null;
    },
    email: (c) => asEmail(c.email) ?? asEmail(c.preferred_username),
  };
}

export function providerList(env: Env) {
  return PROVIDERS.map((id) => {
    const p = providerConfig(env, id);
    return { id, name: id === 'google' ? 'Google' : 'Microsoft', enabled: Boolean(p) };
  });
}

// ------------------------------------------------------------------ state

/** Short-lived, HMAC-signed state kept in an HttpOnly cookie between start and callback. */
export interface OAuthState {
  provider: ProviderId;
  state: string;
  nonce: string;
  verifier: string;
  next: string;
  exp: number; // unix seconds
}

export const STATE_COOKIE = 'tomato_oauth';
export const STATE_TTL_SECONDS = 600;
const enc = new TextEncoder();
const random = (n = 32) => b64url(crypto.getRandomValues(new Uint8Array(n)));

async function hmac(secret: string, data: string): Promise<string> {
  const key = await crypto.subtle.importKey(
    'raw',
    enc.encode(`oauth-state:${secret}`),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign'],
  );
  return b64url(await crypto.subtle.sign('HMAC', key, enc.encode(data)));
}

function sameString(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let d = 0;
  for (let i = 0; i < a.length; i++) d |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return d === 0;
}

/** Only same-site paths (no scheme, no `//host`, no backslashes). */
export function safeNext(next: unknown): string {
  return typeof next === 'string' && /^\/(?![/\\])[^\s\\]*$/.test(next) && next.length <= 300 ? next : '/';
}

export async function newState(secret: string, provider: ProviderId, next: unknown) {
  const s: OAuthState = {
    provider,
    state: random(),
    nonce: random(),
    verifier: random(48),
    next: safeNext(next),
    exp: Math.floor(Date.now() / 1000) + STATE_TTL_SECONDS,
  };
  const payload = b64url(enc.encode(JSON.stringify(s)));
  const challenge = b64url(await crypto.subtle.digest('SHA-256', enc.encode(s.verifier)));
  return { state: s, cookie: `${payload}.${await hmac(secret, payload)}`, challenge };
}

export async function readState(secret: string, cookie: string | undefined): Promise<OAuthState | null> {
  if (!cookie) return null;
  const [payload, sig] = cookie.split('.');
  if (!payload || !sig || !sameString(sig, await hmac(secret, payload))) return null;
  try {
    const s = JSON.parse(new TextDecoder().decode(b64urlDecode(payload))) as OAuthState;
    if (!PROVIDERS.includes(s.provider) || typeof s.exp !== 'number' || s.exp < Math.floor(Date.now() / 1000))
      return null;
    return s;
  } catch {
    return null;
  }
}

/**
 * Marks a state as used (single use: a replayed callback is refused even with
 * the cookie). Rows expire with the state and are pruned here.
 */
export async function consumeState(db: D1Database, s: OAuthState): Promise<boolean> {
  const now = Math.floor(Date.now() / 1000);
  try {
    await db.batch([
      db.prepare('DELETE FROM oauth_used_states WHERE expires_at < ?').bind(now),
      db.prepare('INSERT INTO oauth_used_states (state, expires_at) VALUES (?, ?)').bind(s.state, s.exp),
    ]);
    return true;
  } catch (err) {
    if (isUniqueViolation(err)) return false;
    throw err;
  }
}

export function authorizeUrl(p: ProviderConfig, redirectUri: string, s: OAuthState, challenge: string): string {
  const u = new URL(p.authorizeUrl);
  u.search = new URLSearchParams({
    client_id: p.clientId,
    response_type: 'code',
    redirect_uri: redirectUri,
    scope: 'openid email profile',
    state: s.state,
    nonce: s.nonce,
    code_challenge: challenge,
    code_challenge_method: 'S256',
    prompt: 'select_account',
  }).toString();
  return u.toString();
}

// ------------------------------------------------------------------ callback

export class OAuthError extends Error {
  constructor(readonly code: string) {
    super(code);
  }
}

// ------------------------------------------------------------------ ID token signature

interface Jwk {
  kid?: string;
  kty?: string;
  n?: string;
  e?: string;
}
const JWKS_TTL_MS = 60 * 60 * 1000;
const jwksCache = new Map<string, { keys: Jwk[]; at: number }>();

async function fetchJwks(url: string, force: boolean): Promise<Jwk[]> {
  const hit = jwksCache.get(url);
  if (hit && !force && Date.now() - hit.at < JWKS_TTL_MS) return hit.keys;
  const res = await fetch(url, { headers: { Accept: 'application/json' } });
  const body = (await res.json().catch(() => null)) as { keys?: unknown } | null;
  if (!res.ok || !Array.isArray(body?.keys)) throw new OAuthError('OAUTH_INVALID_TOKEN');
  const keys = body.keys as Jwk[];
  jwksCache.set(url, { keys, at: Date.now() });
  return keys;
}

/** Verifies an RS256 ID token signature against the provider's published keys (refetched once on an unknown kid). */
export async function verifySignature(jwksUrl: string, token: string): Promise<void> {
  const [h, p, sig] = token.split('.');
  let header: { alg?: unknown; kid?: unknown };
  try {
    header = JSON.parse(new TextDecoder().decode(b64urlDecode(h!))) as typeof header;
  } catch {
    throw new OAuthError('OAUTH_INVALID_TOKEN');
  }
  if (header.alg !== 'RS256' || typeof header.kid !== 'string' || !sig) throw new OAuthError('OAUTH_INVALID_TOKEN');
  let jwk = (await fetchJwks(jwksUrl, false)).find((k) => k.kid === header.kid);
  if (!jwk) jwk = (await fetchJwks(jwksUrl, true)).find((k) => k.kid === header.kid);
  if (!jwk || jwk.kty !== 'RSA' || !jwk.n || !jwk.e) throw new OAuthError('OAUTH_INVALID_TOKEN');
  const key = await crypto.subtle.importKey(
    'jwk',
    { kty: 'RSA', n: jwk.n, e: jwk.e, alg: 'RS256', ext: true },
    { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' },
    false,
    ['verify'],
  );
  const ok = await crypto.subtle.verify('RSASSA-PKCS1-v1_5', key, b64urlDecode(sig), enc.encode(`${h}.${p}`));
  if (!ok) throw new OAuthError('OAUTH_INVALID_TOKEN');
}

/** Test hook: forget cached provider keys. */
export const clearJwksCache = () => jwksCache.clear();

/**
 * Exchanges the code at the provider's token endpoint (server to server, with
 * the client secret, PKCE verifier and the same redirect URI) and verifies the
 * ID token: RS256 signature against the provider's keys, audience, issuer
 * (and Microsoft tenant), expiry, issued-at and nonce. Nothing the browser
 * sends about the user is trusted; identity comes only from this token.
 */
export async function exchangeCode(p: ProviderConfig, code: string, redirectUri: string, s: OAuthState) {
  const res = await fetch(p.tokenUrl, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded', Accept: 'application/json' },
    body: new URLSearchParams({
      grant_type: 'authorization_code',
      code,
      redirect_uri: redirectUri,
      client_id: p.clientId,
      client_secret: p.clientSecret,
      code_verifier: s.verifier,
    }).toString(),
  });
  const body = (await res.json().catch(() => null)) as { id_token?: unknown } | null;
  if (!res.ok || !body || typeof body.id_token !== 'string') throw new OAuthError('OAUTH_EXCHANGE_FAILED');
  const parts = body.id_token.split('.');
  if (parts.length !== 3) throw new OAuthError('OAUTH_INVALID_TOKEN');
  await verifySignature(p.jwksUrl, body.id_token);
  let claims: Record<string, unknown>;
  try {
    claims = JSON.parse(new TextDecoder().decode(b64urlDecode(parts[1]!))) as Record<string, unknown>;
  } catch {
    throw new OAuthError('OAUTH_INVALID_TOKEN');
  }
  const now = Math.floor(Date.now() / 1000);
  const aud = claims.aud;
  const audOk = aud === p.clientId || (Array.isArray(aud) && aud.includes(p.clientId));
  if (
    !audOk ||
    !p.issuerOk(claims.iss, claims) ||
    typeof claims.exp !== 'number' ||
    claims.exp < now - 60 ||
    (typeof claims.iat === 'number' && claims.iat > now + 300) ||
    typeof claims.nonce !== 'string' ||
    !sameString(claims.nonce, s.nonce) ||
    !str(claims.sub)
  ) {
    throw new OAuthError('OAUTH_INVALID_TOKEN');
  }
  return claims;
}

/** Finds or creates the TOMATO user for a verified social identity and issues a session token. */
export async function signInWithIdentity(
  db: D1Database,
  conf: Config,
  secret: string,
  p: ProviderConfig,
  claims: Record<string, unknown>,
) {
  const subject = str(claims.sub)!;
  const linked = await db
    .prepare(`${USER_SQL} JOIN user_identities i ON i.user_id = u.id WHERE i.provider = ? AND i.subject = ?`)
    .bind(p.id, subject)
    .first<UserRow>();
  if (linked) return { ...(await issue(conf, secret, linked)), created: false, linked: false };

  // Accounts are only created or linked for an email the provider vouches for.
  const email = p.verifiedEmail(claims);
  if (!email) throw new OAuthError(p.email(claims) ? 'OAUTH_EMAIL_UNVERIFIED' : 'OAUTH_EMAIL_MISSING');
  const now = await dbNow(db);
  const identity = (userId: string) =>
    db
      .prepare(
        'INSERT INTO user_identities (id, user_id, provider, subject, email, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
      )
      .bind(uuid(), userId, p.id, subject, email, now, now);

  const existing = await db.prepare(`${USER_SQL} WHERE u.email = ?`).bind(email).first<UserRow>();
  if (existing) {
    // Link only to an existing *customer* account (the email is provider-verified above).
    if (existing.role !== 'customer') throw new OAuthError('OAUTH_EMAIL_IN_USE');
    try {
      await identity(existing.id).run();
    } catch (err) {
      if (!isUniqueViolation(err)) throw err; // a parallel callback linked it first
    }
    return { ...(await issue(conf, secret, existing)), created: false, linked: true };
  }

  const name = (str(claims.name) ?? email.split('@')[0]!).slice(0, 100);
  const userId = uuid();
  try {
    await db.batch([
      db
        .prepare(
          "INSERT INTO users (id, email, password_hash, role, name, created_at, updated_at) VALUES (?, ?, ?, 'customer', ?, ?, ?)",
        )
        .bind(userId, email, NO_PASSWORD, name, now, now),
      db
        .prepare('INSERT INTO customers (id, user_id, created_at, updated_at) VALUES (?, ?, ?, ?)')
        .bind(uuid(), userId, now, now),
      identity(userId),
    ]);
  } catch (err) {
    if (isUniqueViolation(err)) throw new OAuthError('OAUTH_EMAIL_IN_USE');
    throw err;
  }
  const user = await db.prepare(`${USER_SQL} WHERE u.id = ?`).bind(userId).first<UserRow>();
  if (!user) throw AppError.notFound('User not found');
  return { ...(await issue(conf, secret, user)), created: true, linked: false };
}

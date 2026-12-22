import { AppError } from '../http/errors';
import { ROLES, type AuthContext, type RoleName } from '../../../src/common/types/auth';

/**
 * HS256 JWTs with WebCrypto (no Node crypto). Same claims and error codes as
 * src/modules/auth/token.service.ts: sub = user id, role, aid = actor id,
 * iss, iat, exp.
 */
const enc = new TextEncoder();
const keyCache = new Map<string, Promise<CryptoKey>>();

function hmacKey(secret: string): Promise<CryptoKey> {
  let k = keyCache.get(secret);
  if (!k) {
    k = crypto.subtle.importKey('raw', enc.encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, [
      'sign',
      'verify',
    ]);
    keyCache.set(secret, k);
  }
  return k;
}

export function b64url(bytes: ArrayBuffer | Uint8Array): string {
  const u8 = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  let s = '';
  for (let i = 0; i < u8.length; i++) s += String.fromCharCode(u8[i]!);
  return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

export function b64urlDecode(s: string): Uint8Array {
  const pad = s.length % 4 === 0 ? '' : '='.repeat(4 - (s.length % 4));
  const bin = atob(s.replace(/-/g, '+').replace(/_/g, '/') + pad);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

const HEADER = b64url(enc.encode(JSON.stringify({ alg: 'HS256', typ: 'JWT' })));

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function readClaims(p: unknown): { sub: string; role: RoleName; aid?: string; iss: string; exp: number } | null {
  if (!p || typeof p !== 'object') return null;
  const c = p as Record<string, unknown>;
  if (typeof c.sub !== 'string' || !UUID.test(c.sub)) return null;
  if (typeof c.role !== 'string' || !(ROLES as readonly string[]).includes(c.role)) return null;
  if (c.aid !== undefined && (typeof c.aid !== 'string' || !UUID.test(c.aid))) return null;
  if (typeof c.iss !== 'string' || typeof c.exp !== 'number') return null;
  return { sub: c.sub, role: c.role as RoleName, aid: c.aid as string | undefined, iss: c.iss, exp: c.exp };
}

export interface JwtOptions {
  secret: string;
  issuer: string;
}

export async function signAccessToken(
  ctx: AuthContext,
  opts: JwtOptions & { expiresInSeconds: number },
): Promise<{ token: string; expiresIn: string }> {
  const now = Math.floor(Date.now() / 1000);
  const payload: Record<string, unknown> = {
    role: ctx.role,
    iat: now,
    exp: now + opts.expiresInSeconds,
    iss: opts.issuer,
    sub: ctx.userId,
  };
  if (ctx.actorId) payload.aid = ctx.actorId;
  const body = `${HEADER}.${b64url(enc.encode(JSON.stringify(payload)))}`;
  const sig = await crypto.subtle.sign('HMAC', await hmacKey(opts.secret), enc.encode(body));
  return { token: `${body}.${b64url(sig)}`, expiresIn: `${opts.expiresInSeconds}s` };
}

const invalid = () => AppError.unauthorized('Invalid authentication token', 'INVALID_TOKEN');

export async function verifyAccessToken(token: string, opts: JwtOptions): Promise<AuthContext> {
  const parts = token.split('.');
  if (parts.length !== 3) throw invalid();
  const [h, p, s] = parts as [string, string, string];
  let header: { alg?: string };
  let payload: unknown;
  let sig: Uint8Array;
  try {
    header = JSON.parse(new TextDecoder().decode(b64urlDecode(h))) as { alg?: string };
    payload = JSON.parse(new TextDecoder().decode(b64urlDecode(p)));
    sig = b64urlDecode(s);
  } catch {
    throw invalid();
  }
  if (header.alg !== 'HS256') throw invalid();
  // crypto.subtle.verify compares in constant time.
  const ok = await crypto.subtle.verify('HMAC', await hmacKey(opts.secret), sig, enc.encode(`${h}.${p}`));
  if (!ok) throw invalid();
  const claims = readClaims(payload);
  if (!claims || claims.iss !== opts.issuer) throw invalid();
  if (claims.exp <= Math.floor(Date.now() / 1000)) throw AppError.unauthorized('Token has expired', 'TOKEN_EXPIRED');
  const { sub, role, aid } = claims;
  if (role !== 'admin' && !aid) throw invalid();
  return { userId: sub, role, actorId: aid };
}

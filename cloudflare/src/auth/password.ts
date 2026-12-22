import { b64url, b64urlDecode } from './jwt';

/**
 * Password hashing with PBKDF2-HMAC-SHA256 from WebCrypto.
 *
 * bcrypt (used by the Node backend) is pure JavaScript on Workers and costs
 * ~100 ms of CPU per hash at cost 10, far above the Workers Free plan's
 * 10 ms CPU budget per request. PBKDF2 runs natively. The iteration count is
 * PASSWORD_PBKDF2_ITERATIONS (default 20,000); raise it on the Workers Paid
 * plan, where requests may use more CPU. Hashes record their own iteration
 * count, so changing it never breaks existing logins.
 *
 * Format: pbkdf2_sha256$<iterations>$<salt b64url>$<hash b64url>
 */
const enc = new TextEncoder();

async function derive(password: string, salt: Uint8Array, iterations: number): Promise<Uint8Array> {
  const key = await crypto.subtle.importKey('raw', enc.encode(password), 'PBKDF2', false, ['deriveBits']);
  const bits = await crypto.subtle.deriveBits({ name: 'PBKDF2', hash: 'SHA-256', salt, iterations }, key, 256);
  return new Uint8Array(bits);
}

export async function hashPassword(password: string, iterations: number): Promise<string> {
  const salt = crypto.getRandomValues(new Uint8Array(16));
  const hash = await derive(password, salt, iterations);
  return `pbkdf2_sha256$${iterations}$${b64url(salt)}$${b64url(hash)}`;
}

function equal(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false;
  const subtle = crypto.subtle as SubtleCrypto & {
    timingSafeEqual?: (a: ArrayBufferView, b: ArrayBufferView) => boolean;
  };
  if (typeof subtle.timingSafeEqual === 'function') return subtle.timingSafeEqual(a, b);
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a[i]! ^ b[i]!;
  return diff === 0;
}

export async function verifyPassword(password: string, stored: string): Promise<boolean> {
  const parts = stored.split('$');
  if (parts.length !== 4 || parts[0] !== 'pbkdf2_sha256') return false;
  const iterations = Number(parts[1]);
  if (!Number.isInteger(iterations) || iterations < 1000 || iterations > 1_000_000) return false;
  const hash = await derive(password, b64urlDecode(parts[2]!), iterations);
  return equal(hash, b64urlDecode(parts[3]!));
}

/** Spends the same work for unknown emails so response time does not reveal which emails exist. */
export async function burnPasswordCheck(password: string, iterations: number): Promise<void> {
  await derive(password, new Uint8Array(16), iterations);
}

/** Marker for accounts that can only use issued tokens (evaluation actors): no password verifies against it. */
export const NO_PASSWORD = 'disabled$token-only';

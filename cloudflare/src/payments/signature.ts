import { parseSignatureHeader, type VerifyResult } from '../../../src/modules/payments/webhook-signature';

/**
 * Webhook signature check with WebCrypto, same scheme and results as
 * src/modules/payments/webhook-signature.ts:
 *   X-Signature: t=<unix seconds>,v1=<hex HMAC-SHA256(secret, "<t>.<raw body>")>
 * The HMAC covers the exact raw bytes received, never re-serialized JSON.
 */
const enc = new TextEncoder();

async function hmacHex(secret: string, timestamp: number, rawBody: Uint8Array): Promise<Uint8Array> {
  const key = await crypto.subtle.importKey('raw', enc.encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, [
    'sign',
  ]);
  const prefix = enc.encode(`${timestamp}.`);
  const msg = new Uint8Array(prefix.length + rawBody.length);
  msg.set(prefix, 0);
  msg.set(rawBody, prefix.length);
  return new Uint8Array(await crypto.subtle.sign('HMAC', key, msg));
}

const toHex = (b: Uint8Array) => [...b].map((x) => x.toString(16).padStart(2, '0')).join('');
const fromHex = (s: string) => new Uint8Array(s.match(/../g)!.map((h) => parseInt(h, 16)));

function constantTimeEqual(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false;
  const subtle = crypto.subtle as SubtleCrypto & {
    timingSafeEqual?: (a: ArrayBufferView, b: ArrayBufferView) => boolean;
  };
  if (typeof subtle.timingSafeEqual === 'function') return subtle.timingSafeEqual(a, b);
  let d = 0;
  for (let i = 0; i < a.length; i++) d |= a[i]! ^ b[i]!;
  return d === 0;
}

export async function computeSignatureHex(
  secret: string,
  timestamp: number,
  rawBody: Uint8Array | string,
): Promise<string> {
  const body = typeof rawBody === 'string' ? enc.encode(rawBody) : rawBody;
  return toHex(await hmacHex(secret, timestamp, body));
}

export async function buildSignatureHeader(
  secret: string,
  rawBody: string,
  timestamp = Math.floor(Date.now() / 1000),
): Promise<string> {
  return `t=${timestamp},v1=${await computeSignatureHex(secret, timestamp, rawBody)}`;
}

export async function verifySignature(params: {
  header: string | undefined;
  rawBody: Uint8Array;
  secret: string;
  toleranceSeconds: number;
  nowSeconds?: number;
}): Promise<VerifyResult> {
  if (!params.header) return { ok: false, reason: 'SIGNATURE_MISSING' };
  const parsed = parseSignatureHeader(params.header);
  if (!parsed) return { ok: false, reason: 'SIGNATURE_MALFORMED' };
  const now = params.nowSeconds ?? Math.floor(Date.now() / 1000);
  if (Math.abs(now - parsed.timestamp) > params.toleranceSeconds)
    return { ok: false, reason: 'TIMESTAMP_OUT_OF_TOLERANCE' };
  const expected = await hmacHex(params.secret, parsed.timestamp, params.rawBody);
  let match = false;
  for (const candidate of parsed.signatures) if (constantTimeEqual(fromHex(candidate), expected)) match = true;
  return match ? { ok: true, timestamp: parsed.timestamp } : { ok: false, reason: 'INVALID_SIGNATURE' };
}

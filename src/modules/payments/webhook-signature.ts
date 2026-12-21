import { createHmac, timingSafeEqual } from 'node:crypto';

/**
 * Mock provider signature scheme:
 *   X-Signature: t=<unix seconds>,v1=<hex HMAC-SHA256(secret, "<t>.<raw body>")>
 * The HMAC is computed over the exact bytes received — never re-serialized JSON.
 */
export function computeSignature(secret: string, timestamp: number | string, rawBody: Buffer | string): string {
  const body = typeof rawBody === 'string' ? Buffer.from(rawBody, 'utf8') : rawBody;
  return createHmac('sha256', secret).update(`${timestamp}.`, 'utf8').update(body).digest('hex');
}

export function buildSignatureHeader(
  secret: string,
  rawBody: Buffer | string,
  timestamp = Math.floor(Date.now() / 1000),
): string {
  return `t=${timestamp},v1=${computeSignature(secret, timestamp, rawBody)}`;
}

export interface ParsedSignature {
  timestamp: number;
  signatures: string[];
}

/** Parses "t=...,v1=...[,v1=...]". Returns null when malformed. */
export function parseSignatureHeader(header: string | undefined): ParsedSignature | null {
  if (!header || header.length > 1024) return null;
  let timestamp: number | null = null;
  const signatures: string[] = [];
  for (const part of header.split(',')) {
    const idx = part.indexOf('=');
    if (idx <= 0) return null;
    const key = part.slice(0, idx).trim();
    const value = part.slice(idx + 1).trim();
    if (key === 't') {
      if (!/^\d{1,12}$/.test(value) || timestamp !== null) return null;
      timestamp = Number(value);
    } else if (key === 'v1') {
      if (!/^[0-9a-fA-F]{64}$/.test(value)) return null;
      signatures.push(value.toLowerCase());
    }
    // Unknown schemes (e.g. v0) are ignored, as with common webhook providers.
  }
  if (timestamp === null || signatures.length === 0) return null;
  return { timestamp, signatures };
}

export type VerifyResult =
  | { ok: true; timestamp: number }
  | {
      ok: false;
      reason: 'SIGNATURE_MISSING' | 'SIGNATURE_MALFORMED' | 'TIMESTAMP_OUT_OF_TOLERANCE' | 'INVALID_SIGNATURE';
    };

export function verifySignature(params: {
  header: string | undefined;
  rawBody: Buffer;
  secret: string;
  toleranceSeconds: number;
  nowSeconds?: number;
}): VerifyResult {
  if (!params.header) return { ok: false, reason: 'SIGNATURE_MISSING' };
  const parsed = parseSignatureHeader(params.header);
  if (!parsed) return { ok: false, reason: 'SIGNATURE_MALFORMED' };
  const now = params.nowSeconds ?? Math.floor(Date.now() / 1000);
  if (Math.abs(now - parsed.timestamp) > params.toleranceSeconds) {
    return { ok: false, reason: 'TIMESTAMP_OUT_OF_TOLERANCE' };
  }
  const expected = Buffer.from(computeSignature(params.secret, parsed.timestamp, params.rawBody), 'hex');
  let match = false;
  for (const candidate of parsed.signatures) {
    const given = Buffer.from(candidate, 'hex');
    // Lengths are equal (64 hex chars enforced); timingSafeEqual is constant-time.
    if (given.length === expected.length && timingSafeEqual(given, expected)) match = true;
  }
  return match ? { ok: true, timestamp: parsed.timestamp } : { ok: false, reason: 'INVALID_SIGNATURE' };
}

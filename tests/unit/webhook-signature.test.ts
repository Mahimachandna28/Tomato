import { createHmac } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import {
  buildSignatureHeader,
  computeSignature,
  parseSignatureHeader,
  verifySignature,
} from '../../src/modules/payments/webhook-signature';

const SECRET = 'whsec_aiopen_r2_test';
const BODY = '{"id":"evt_123","type":"payment.succeeded","data":{"order_id":"order_123","amount":500}}';

describe('webhook signature', () => {
  it('matches HMAC-SHA256(secret, "<t>.<raw body>") in hex', () => {
    const t = 1_700_000_000;
    const expected = createHmac('sha256', SECRET).update(`${t}.${BODY}`).digest('hex');
    expect(computeSignature(SECRET, t, BODY)).toBe(expected);
    expect(buildSignatureHeader(SECRET, BODY, t)).toBe(`t=${t},v1=${expected}`);
  });

  it('verifies a valid header', () => {
    const now = 1_700_000_000;
    const header = buildSignatureHeader(SECRET, BODY, now);
    expect(
      verifySignature({ header, rawBody: Buffer.from(BODY), secret: SECRET, toleranceSeconds: 300, nowSeconds: now }),
    ).toEqual({
      ok: true,
      timestamp: now,
    });
  });

  it('is sensitive to the exact raw bytes (no re-serialization)', () => {
    const now = 1_700_000_000;
    const header = buildSignatureHeader(SECRET, BODY, now);
    const reserialized = JSON.stringify(JSON.parse(BODY), null, 2);
    const r = verifySignature({
      header,
      rawBody: Buffer.from(reserialized),
      secret: SECRET,
      toleranceSeconds: 300,
      nowSeconds: now,
    });
    expect(r).toEqual({ ok: false, reason: 'INVALID_SIGNATURE' });
  });

  it('rejects wrong secrets, stale and future timestamps', () => {
    const now = 1_700_000_000;
    const forged = buildSignatureHeader('whsec_wrong', BODY, now);
    expect(
      verifySignature({
        header: forged,
        rawBody: Buffer.from(BODY),
        secret: SECRET,
        toleranceSeconds: 300,
        nowSeconds: now,
      }).ok,
    ).toBe(false);
    const stale = buildSignatureHeader(SECRET, BODY, now - 301);
    expect(
      verifySignature({
        header: stale,
        rawBody: Buffer.from(BODY),
        secret: SECRET,
        toleranceSeconds: 300,
        nowSeconds: now,
      }),
    ).toEqual({
      ok: false,
      reason: 'TIMESTAMP_OUT_OF_TOLERANCE',
    });
    const future = buildSignatureHeader(SECRET, BODY, now + 301);
    expect(
      verifySignature({
        header: future,
        rawBody: Buffer.from(BODY),
        secret: SECRET,
        toleranceSeconds: 300,
        nowSeconds: now,
      }).ok,
    ).toBe(false);
  });

  it('parses and rejects malformed headers', () => {
    expect(parseSignatureHeader('t=1,v1=' + 'a'.repeat(64))).toEqual({ timestamp: 1, signatures: ['a'.repeat(64)] });
    expect(parseSignatureHeader('t=1,v1=' + 'a'.repeat(64) + ',v1=' + 'b'.repeat(64))?.signatures).toHaveLength(2);
    for (const bad of [
      '',
      'garbage',
      't=abc,v1=' + 'a'.repeat(64),
      't=1',
      'v1=' + 'a'.repeat(64),
      't=1,v1=xyz',
      't=1,t=2,v1=' + 'a'.repeat(64),
    ]) {
      expect(parseSignatureHeader(bad), bad).toBeNull();
    }
    expect(
      verifySignature({ header: undefined, rawBody: Buffer.from(BODY), secret: SECRET, toleranceSeconds: 300 }),
    ).toEqual({
      ok: false,
      reason: 'SIGNATURE_MISSING',
    });
  });
});

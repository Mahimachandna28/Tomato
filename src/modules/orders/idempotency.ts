import { createHash } from 'node:crypto';
import type { Request } from 'express';
import { AppError } from '../../common/errors/app-error';
import { prisma } from '../../database/prisma';

const KEY_PATTERN = /^[\x21-\x7E]{1,255}$/; // visible ASCII, 1..255 chars

export function readIdempotencyKey(req: Request): string {
  const raw = req.header('Idempotency-Key');
  if (raw === undefined || raw.trim() === '') {
    throw AppError.badRequest('Idempotency-Key header is required', 'IDEMPOTENCY_KEY_REQUIRED');
  }
  const key = raw.trim();
  if (!KEY_PATTERN.test(key)) {
    throw AppError.badRequest('Idempotency-Key must be 1-255 visible ASCII characters', 'IDEMPOTENCY_KEY_INVALID');
  }
  return key;
}

/**
 * POST /api/orders: the key is optional. Absent (or blank) means a plain create
 * with no de-duplication; a present key must be valid and gets full idempotency.
 */
export function readOptionalIdempotencyKey(req: Request): string | null {
  const raw = req.header('Idempotency-Key');
  if (raw === undefined || raw.trim() === '') return null;
  return readIdempotencyKey(req);
}

function canonical(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonical);
  if (value && typeof value === 'object') {
    return Object.fromEntries(
      Object.keys(value as Record<string, unknown>)
        .sort()
        .map((k) => [k, canonical((value as Record<string, unknown>)[k])]),
    );
  }
  return value;
}

/** Stable fingerprint of the validated request, used to detect key reuse with a different payload. */
export function requestFingerprint(input: unknown): string {
  return createHash('sha256')
    .update(JSON.stringify(canonical(input)))
    .digest('hex');
}

export interface IdempotentHit {
  orderId: string;
  responseCode: number;
}

/**
 * Returns the original order for (customer, key) or null. A key reused with a
 * different payload is a client error, never a silent second order.
 */
export async function findIdempotentOrder(
  customerId: string,
  key: string,
  fingerprint: string,
): Promise<IdempotentHit | null> {
  const record = await prisma.idempotencyRecord.findUnique({
    where: { customerId_key: { customerId, key } },
    select: { orderId: true, requestHash: true, responseCode: true },
  });
  if (!record) return null;
  if (record.requestHash !== fingerprint) {
    throw AppError.unprocessable(
      'Idempotency-Key was already used with a different request body',
      'IDEMPOTENCY_KEY_REUSED',
    );
  }
  return { orderId: record.orderId, responseCode: record.responseCode };
}

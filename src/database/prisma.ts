import { Prisma, PrismaClient } from '@prisma/client';
import { logger } from '../config/logger';

export const prisma = new PrismaClient({
  log: [
    { emit: 'event', level: 'warn' },
    { emit: 'event', level: 'error' },
  ],
  transactionOptions: { maxWait: 10_000, timeout: 20_000 },
});

prisma.$on('warn', (e) => logger.warn({ prisma: e.message }, 'prisma warning'));
prisma.$on('error', (e) => logger.error({ prisma: e.message }, 'prisma error'));

export type Tx = Prisma.TransactionClient;

const RETRYABLE_PG_CODES = new Set(['40001', '40P01']); // serialization_failure, deadlock_detected

export function isRetryableTxError(err: unknown): boolean {
  if (err instanceof Prisma.PrismaClientKnownRequestError) {
    if (err.code === 'P2034') return true; // write conflict / deadlock
    const meta = err.meta as { code?: string } | undefined;
    if (meta?.code && RETRYABLE_PG_CODES.has(meta.code)) return true;
  }
  const msg = err instanceof Error ? err.message : '';
  return /deadlock detected|could not serialize access/i.test(msg);
}

export function isUniqueViolation(err: unknown, target?: string): boolean {
  if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === 'P2002') {
    if (!target) return true;
    const t = (err.meta as { target?: string | string[] } | undefined)?.target;
    return Array.isArray(t) ? t.some((x) => x.includes(target)) : typeof t === 'string' && t.includes(target);
  }
  const msg = err instanceof Error ? err.message : '';
  if (/23505|unique constraint/i.test(msg)) return !target || msg.includes(target);
  return false;
}

/**
 * Runs fn in an interactive transaction, retrying on deadlocks/serialization
 * failures. Row locks (SELECT ... FOR UPDATE) inside fn provide the actual
 * mutual exclusion; the retry only handles PostgreSQL aborting a victim.
 */
export async function withTransaction<T>(fn: (tx: Tx) => Promise<T>, attempts = 4): Promise<T> {
  let lastErr: unknown;
  for (let i = 0; i < attempts; i++) {
    try {
      return await prisma.$transaction(fn);
    } catch (err) {
      lastErr = err;
      if (!isRetryableTxError(err) || i === attempts - 1) throw err;
      await new Promise((r) => setTimeout(r, 10 * 2 ** i + Math.random() * 20));
    }
  }
  throw lastErr;
}

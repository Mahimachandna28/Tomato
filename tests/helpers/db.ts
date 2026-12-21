import { prisma } from '../../src/database/prisma';
import { redis } from '../../src/database/redis';

const TABLES = [
  'delay_classifications',
  'outbox_events',
  'idempotency_records',
  'order_events',
  'rider_assignments',
  'delivery_offers',
  'payment_events',
  'payments',
  'order_items',
  'orders',
  'riders',
  'restaurants',
  'customers',
  'users',
];

/** Truncates all tables and flushes the test Redis DB. Refuses non-test databases. */
export async function resetState(): Promise<void> {
  const rows = await prisma.$queryRaw<{ db: string }[]>`SELECT current_database() AS db`;
  const db = rows[0]?.db ?? '';
  if (!db.endsWith('_test')) throw new Error(`Refusing to truncate non-test database "${db}"`);
  await prisma.$executeRawUnsafe(`TRUNCATE ${TABLES.map((t) => `"${t}"`).join(', ')} RESTART IDENTITY CASCADE`);
  const redisDb = (redis.options.db ?? 0) as number;
  if (redisDb !== 15) throw new Error(`Refusing to flush Redis db ${redisDb}; tests use db 15`);
  await redis.flushdb();
}

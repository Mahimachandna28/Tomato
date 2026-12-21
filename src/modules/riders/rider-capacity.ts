import type { Tx } from '../../database/prisma';

/**
 * Capacity reservations are conditional single-statement UPDATEs. PostgreSQL
 * evaluates the WHERE clause against the latest committed row version while
 * holding the row lock, so two concurrent reservations can never both pass
 * "active_count < capacity" for the last slot. The CHECK constraint
 * riders_active_count_within_capacity is the final backstop.
 */
export async function reserveRiderSlot(
  tx: Tx,
  riderId: string,
): Promise<{ activeCount: number; capacity: number } | null> {
  const rows = await tx.$queryRaw<{ active_count: number; capacity: number }[]>`
    UPDATE riders
       SET active_count = active_count + 1, updated_at = now()
     WHERE id = ${riderId}::uuid AND active_count < capacity
     RETURNING active_count, capacity`;
  const row = rows[0];
  return row ? { activeCount: row.active_count, capacity: row.capacity } : null;
}

/** Releases one reserved slot; never drops below zero. */
export async function releaseRiderSlot(tx: Tx, riderId: string): Promise<boolean> {
  const count = await tx.$executeRaw`
    UPDATE riders
       SET active_count = active_count - 1, updated_at = now()
     WHERE id = ${riderId}::uuid AND active_count > 0`;
  return count === 1;
}

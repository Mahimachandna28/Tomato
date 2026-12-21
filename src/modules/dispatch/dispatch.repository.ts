import { prisma, type Tx } from '../../database/prisma';

export interface CarriedOrderRow {
  rider_id: string;
  order_id: string;
  status: string;
  batch_id: string | null;
  assigned_at: Date | null;
  pickup_lat: number;
  pickup_lng: number;
  delivery_lat: number;
  delivery_lng: number;
}

export interface RiderAvailabilityRow {
  id: string;
  capacity: number;
  active_count: number;
  pending: number;
}

export const dispatchRepository = {
  /**
   * Authoritative availability for riders returned by Redis. Riders at
   * capacity are filtered here; pending (unexpired) offers count as tentative
   * load so a rider is never offered more orders than they could accept.
   */
  async availability(riderIds: string[]): Promise<RiderAvailabilityRow[]> {
    if (riderIds.length === 0) return [];
    return prisma.$queryRaw<RiderAvailabilityRow[]>`
      SELECT r.id, r.capacity, r.active_count,
             (SELECT count(*)::int FROM delivery_offers o
               WHERE o.rider_id = r.id AND o.status = 'PENDING' AND o.expires_at > clock_timestamp()) AS pending
        FROM riders r
       WHERE r.id = ANY(${riderIds}::uuid[])
         AND r.active_count < r.capacity`;
  },

  /** The single active order of each rider carrying exactly one (batching input). */
  async carriedOrders(riderIds: string[]): Promise<CarriedOrderRow[]> {
    if (riderIds.length === 0) return [];
    return prisma.$queryRaw<CarriedOrderRow[]>`
      SELECT a.rider_id, o.id AS order_id, o.status::text AS status, o.batch_id, o.assigned_at,
             r.lat AS pickup_lat, r.lng AS pickup_lng, o.delivery_lat, o.delivery_lng
        FROM rider_assignments a
        JOIN riders rd ON rd.id = a.rider_id AND rd.active_count = 1
        JOIN orders o ON o.id = a.order_id
        JOIN restaurants r ON r.id = o.restaurant_id
       WHERE a.status = 'ACTIVE' AND a.rider_id = ANY(${riderIds}::uuid[])`;
  },

  /** READY orders still waiting for a rider whose restaurant lies in the box (surge demand). */
  async unassignedReadyNear(box: { minLat: number; maxLat: number; minLng: number; maxLng: number }): Promise<number> {
    const rows = await prisma.$queryRaw<{ n: number }[]>`
      SELECT count(*)::int AS n FROM orders o JOIN restaurants r ON r.id = o.restaurant_id
       WHERE o.status = 'READY' AND o.assigned_rider_id IS NULL
         AND r.lat BETWEEN ${box.minLat} AND ${box.maxLat}
         AND r.lng BETWEEN ${box.minLng} AND ${box.maxLng}`;
    return rows[0]?.n ?? 0;
  },

  /** Riders recently offered this order (rejected/expired/cancelled) — skipped for a cooldown. */
  async recentOfferees(orderId: string, cooldownSeconds: number): Promise<Set<string>> {
    const rows = await prisma.$queryRaw<{ rider_id: string }[]>`
      SELECT DISTINCT rider_id FROM delivery_offers
       WHERE order_id = ${orderId}::uuid
         AND created_at > clock_timestamp() - make_interval(secs => ${cooldownSeconds})`;
    return new Set(rows.map((r) => r.rider_id));
  },

  /** Expires PENDING offers of this order whose deadline passed (database clock). */
  async expireOverdueForOrder(tx: Tx, orderId: string): Promise<{ id: string; rider_id: string }[]> {
    return tx.$queryRaw<{ id: string; rider_id: string }[]>`
      UPDATE delivery_offers
         SET status = 'EXPIRED', responded_at = clock_timestamp(), response_reason = 'expired', updated_at = now()
       WHERE order_id = ${orderId}::uuid AND status = 'PENDING' AND expires_at <= clock_timestamp()
      RETURNING id, rider_id`;
  },

  async livePendingOffer(tx: Tx | typeof prisma, orderId: string): Promise<{ id: string } | null> {
    const rows = await tx.$queryRaw<{ id: string }[]>`
      SELECT id FROM delivery_offers
       WHERE order_id = ${orderId}::uuid AND status = 'PENDING' AND expires_at > clock_timestamp()`;
    return rows[0] ?? null;
  },

  /** Locks the rider row and returns its load including live pending offers. */
  async lockRiderLoad(tx: Tx, riderId: string): Promise<RiderAvailabilityRow | null> {
    const rows = await tx.$queryRaw<{ id: string; capacity: number; active_count: number }[]>`
      SELECT id, capacity, active_count FROM riders WHERE id = ${riderId}::uuid FOR UPDATE`;
    const rider = rows[0];
    if (!rider) return null;
    const pending = await tx.$queryRaw<{ n: number }[]>`
      SELECT count(*)::int AS n FROM delivery_offers
       WHERE rider_id = ${riderId}::uuid AND status = 'PENDING' AND expires_at > clock_timestamp()`;
    return { ...rider, pending: pending[0]?.n ?? 0 };
  },

  /** Inserts an offer whose deadline is computed by PostgreSQL's clock. */
  async insertOffer(
    tx: Tx,
    data: {
      orderId: string;
      riderId: string;
      ttlSeconds: number;
      distanceKm: number;
      score: number;
      attempt: number;
      batchWithOrderId?: string | null;
      surgeLevel?: number | null;
    },
  ): Promise<{ id: string; expires_at: Date; remaining_ms: number }> {
    const rows = await tx.$queryRaw<{ id: string; expires_at: Date; remaining_ms: number }[]>`
      INSERT INTO delivery_offers
        (id, order_id, rider_id, status, expires_at, distance_km, score, attempt, batch_with_order_id, surge_level, created_at, updated_at)
      VALUES
        (gen_random_uuid(), ${data.orderId}::uuid, ${data.riderId}::uuid, 'PENDING',
         clock_timestamp() + make_interval(secs => ${data.ttlSeconds}),
         ${data.distanceKm}, ${data.score}, ${data.attempt}, ${data.batchWithOrderId ?? null}::uuid, ${data.surgeLevel ?? null},
         now(), now())
      RETURNING id, expires_at, (EXTRACT(EPOCH FROM (expires_at - clock_timestamp())) * 1000)::float8 AS remaining_ms`;
    const row = rows[0];
    if (!row) throw new Error('offer insert returned no row');
    return row;
  },
};

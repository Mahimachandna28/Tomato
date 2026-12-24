import { boundingBox, haversineKm } from '../../../src/common/utils/geo';
import type { AuthContext } from '../../../src/common/types/auth';
import type { LocationPing } from '../../../src/modules/riders/riders.schemas';
import type { Config } from '../env';
import { AppError } from '../http/errors';
import { iso, NOW_MS } from '../lib/db';

export const ridersService = {
  /**
   * GPS ping (every ~5 s per rider). One D1 write: position + last_seen_at
   * from the D1 clock, and ONLINE. The coordinator's sweep marks riders that
   * stop pinging OFFLINE after 60 s, and dispatch ignores stale riders at
   * query time regardless.
   */
  async recordLocation(db: D1Database, ctx: AuthContext, riderId: string, ping: LocationPing) {
    if (ctx.role !== 'rider' || ctx.actorId !== riderId) {
      throw AppError.forbidden('Riders can only update their own location', 'FORBIDDEN_OWNERSHIP');
    }
    const row = await db
      .prepare(
        `UPDATE riders SET last_lat = ?, last_lng = ?, heading = ?, speed_kmph = ?, last_seen_at = ${NOW_MS},
                status = 'ONLINE', updated_at = ${NOW_MS}
          WHERE id = ? RETURNING last_seen_at`,
      )
      .bind(ping.lat, ping.lng, ping.heading ?? null, ping.speed ?? null, riderId)
      .first<{ last_seen_at: number }>();
    if (!row) throw AppError.notFound('Rider not found', 'RIDER_NOT_FOUND');
    return { rider_id: riderId, lat: ping.lat, lng: ping.lng, online: true, recorded_at: iso(row.last_seen_at) };
  },

  async getProfile(db: D1Database, conf: Config, riderId: string) {
    const r = await db
      .prepare(
        `SELECT id, name, capacity, active_count, status, last_lat, last_lng, last_seen_at, ${NOW_MS} AS now
           FROM riders WHERE id = ?`,
      )
      .bind(riderId)
      .first<{
        id: string;
        name: string;
        capacity: number;
        active_count: number;
        status: string;
        last_lat: number | null;
        last_lng: number | null;
        last_seen_at: number | null;
        now: number;
      }>();
    if (!r) throw AppError.notFound('Rider not found', 'RIDER_NOT_FOUND');
    const online =
      r.status === 'ONLINE' &&
      r.last_seen_at !== null &&
      r.now - r.last_seen_at <= conf.riderOfflineAfterSeconds * 1000;
    return {
      id: r.id,
      name: r.name,
      capacity: r.capacity,
      active_count: r.active_count,
      available_capacity: r.capacity - r.active_count,
      status: online ? 'ONLINE' : 'OFFLINE',
      location:
        online && r.last_lat !== null && r.last_lng !== null
          ? { lat: r.last_lat, lng: r.last_lng, recorded_at: iso(r.last_seen_at) }
          : null,
    };
  },

  async nearby(db: D1Database, conf: Config, lat: number, lng: number, radiusKm: number, limit: number) {
    const box = boundingBox({ lat, lng }, radiusKm);
    const rows = (
      await db
        .prepare(
          `SELECT id, last_lat, last_lng, last_seen_at, is_eval FROM riders
            WHERE status = 'ONLINE' AND last_seen_at >= ${NOW_MS} - ?
              AND last_lat BETWEEN ? AND ? AND last_lng BETWEEN ? AND ? LIMIT 1000`,
        )
        .bind(conf.riderOfflineAfterSeconds * 1000, box.minLat, box.maxLat, box.minLng, box.maxLng)
        .all<{ id: string; last_lat: number; last_lng: number; last_seen_at: number; is_eval: number }>()
    ).results;
    // Evaluator riders stay listed (the evaluator relies on this endpoint) but are tagged so admins
    // never mistake them for real fleet.
    return rows
      .map((r) => ({ r, d: haversineKm({ lat, lng }, { lat: r.last_lat, lng: r.last_lng }) }))
      .filter((x) => x.d <= radiusKm)
      .sort((a, b) => a.d - b.d)
      .slice(0, limit)
      .map(({ r, d }) => ({
        rider_id: r.id,
        distance_km: Number(d.toFixed(3)),
        last_seen_at: iso(r.last_seen_at),
        is_eval: r.is_eval === 1,
      }));
  },

  /** GET /api/riders/:id/offers: live offers (PENDING and unexpired by the D1 clock). */
  async listOffers(db: D1Database, ctx: AuthContext, riderId: string) {
    if (ctx.role !== 'admin' && (ctx.role !== 'rider' || ctx.actorId !== riderId)) {
      throw AppError.forbidden('Riders can only act on their own offers', 'FORBIDDEN_OWNERSHIP');
    }
    const rows = (
      await db
        .prepare(
          `SELECT o.id, o.order_id, o.expires_at, (o.expires_at - ${NOW_MS}) AS remaining_ms, o.distance_km, o.batch_with_order_id,
                  ord.total, ord.delivery_lat, ord.delivery_lng,
                  r.id AS restaurant_id, r.name AS restaurant_name, r.lat AS restaurant_lat, r.lng AS restaurant_lng
             FROM delivery_offers o
             JOIN orders ord ON ord.id = o.order_id
             JOIN restaurants r ON r.id = ord.restaurant_id
            WHERE o.rider_id = ? AND o.status = 'PENDING' AND o.expires_at > ${NOW_MS}
            ORDER BY o.created_at`,
        )
        .bind(riderId)
        .all<{
          id: string;
          order_id: string;
          expires_at: number;
          remaining_ms: number;
          distance_km: number | null;
          batch_with_order_id: string | null;
          total: number;
          delivery_lat: number;
          delivery_lng: number;
          restaurant_id: string;
          restaurant_name: string;
          restaurant_lat: number;
          restaurant_lng: number;
        }>()
    ).results;
    return {
      offers: rows.map((r) => ({
        offer_id: r.id,
        order_id: r.order_id,
        status: 'PENDING',
        expires_at: iso(r.expires_at),
        expires_in_ms: Math.max(0, Math.round(r.remaining_ms)),
        distance_km: r.distance_km === null ? null : Number(r.distance_km.toFixed(3)),
        total: r.total,
        batch_with_order_id: r.batch_with_order_id,
        pickup: {
          restaurant_id: r.restaurant_id,
          name: r.restaurant_name,
          lat: r.restaurant_lat,
          lng: r.restaurant_lng,
        },
        dropoff: { lat: r.delivery_lat, lng: r.delivery_lng },
      })),
    };
  },
};

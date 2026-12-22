import { computeEta, DEFAULT_ETA_CONFIG, type EtaConfig, type EtaResult } from '../../../src/modules/tracking/eta';
import type { Config } from '../env';

export const etaConfig = (conf: Config): EtaConfig => ({
  ...DEFAULT_ETA_CONFIG,
  speedKmph: conf.riderSpeedKmph,
  roadFactor: conf.roadDistanceFactor,
  handoverMinutes: conf.handoverMinutes,
  staleFixSeconds: conf.riderOfflineAfterSeconds,
});

/** Everything the ETA engine needs, in one row. */
export interface TrackRow {
  id: string;
  status: string;
  customer_id: string;
  restaurant_lat: number;
  restaurant_lng: number;
  delivery_lat: number;
  delivery_lng: number;
  assigned_rider_id: string | null;
  accepted_at: number | null;
  prep_minutes: number;
  rider_lat: number | null;
  rider_lng: number | null;
  rider_seen_at: number | null;
}

export const TRACK_ROW_SQL = `
  SELECT o.id, o.status, o.customer_id, o.delivery_lat, o.delivery_lng, o.assigned_rider_id, o.accepted_at,
         r.lat AS restaurant_lat, r.lng AS restaurant_lng, r.prep_minutes,
         rd.last_lat AS rider_lat, rd.last_lng AS rider_lng, rd.last_seen_at AS rider_seen_at
    FROM orders o
    JOIN restaurants r ON r.id = o.restaurant_id
    LEFT JOIN riders rd ON rd.id = o.assigned_rider_id
   WHERE o.id = ?`;

export function riderFix(row: TrackRow): { lat: number; lng: number; ts: number } | null {
  if (!row.assigned_rider_id || row.rider_lat === null || row.rider_lng === null || row.rider_seen_at === null)
    return null;
  return { lat: row.rider_lat, lng: row.rider_lng, ts: row.rider_seen_at };
}

export function etaFromRow(row: TrackRow, conf: Config, now = new Date()): EtaResult {
  return computeEta(
    {
      status: row.status as never,
      restaurant: { lat: row.restaurant_lat, lng: row.restaurant_lng },
      dropoff: { lat: row.delivery_lat, lng: row.delivery_lng },
      riderFix: riderFix(row),
      riderAssigned: row.assigned_rider_id !== null,
      prepMinutes: row.prep_minutes || conf.defaultPrepMinutes,
      acceptedAt: row.accepted_at === null ? null : new Date(row.accepted_at),
      now,
    },
    etaConfig(conf),
  );
}

export async function etaFor(db: D1Database, conf: Config, orderId: string): Promise<EtaResult | null> {
  const row = await db.prepare(TRACK_ROW_SQL).bind(orderId).first<TrackRow>();
  return row ? etaFromRow(row, conf) : null;
}

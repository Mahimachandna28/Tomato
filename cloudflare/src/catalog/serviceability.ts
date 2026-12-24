// One delivery rule for the whole storefront: the restaurant list, search, the
// restaurant page, the cart and checkout (server) all decide with these helpers.
// Pure functions with no Worker imports, so the web app bundles the same file.

/** Default radius for restaurants created before migration 0007 gave each its own. */
export const SERVICE_RADIUS_KM = 12;
/** No restaurant delivers further than this; used to prefilter by bounding box. */
export const MAX_RADIUS_KM = 50;

export interface Point {
  lat: number;
  lng: number;
}

export function haversineKm(a: Point, b: Point): number {
  const rad = Math.PI / 180;
  const dLat = (b.lat - a.lat) * rad;
  const dLng = (b.lng - a.lng) * rad;
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(a.lat * rad) * Math.cos(b.lat * rad) * Math.sin(dLng / 2) ** 2;
  return 2 * 6371 * Math.asin(Math.sqrt(h));
}

/** A restaurant's own delivery radius (km), or the default for rows created before migration 0007. */
export function radiusOf(r: { delivery_radius_km?: number | null }): number {
  return r.delivery_radius_km && r.delivery_radius_km > 0 ? r.delivery_radius_km : SERVICE_RADIUS_KM;
}

/** Is the point inside the restaurant's delivery radius? (Distance only.) */
export function deliversTo(r: Point & { delivery_radius_km?: number | null }, at: Point): boolean {
  return haversineKm(at, r) <= radiusOf(r);
}

export type NotServiceableReason = 'INACTIVE' | 'CLOSED' | 'OUT_OF_DELIVERY_AREA';

export interface ServiceableInput extends Point {
  delivery_radius_km?: number | null;
  /** false/0 = listing switched off by the operator; missing = active */
  is_active?: boolean | number | null;
  /** false/0 = kitchen not taking orders right now; missing = open */
  is_open?: boolean | number | null;
}

/**
 * Can this restaurant take an order for delivery to `at` right now?
 * Order of checks gives the most useful reason first.
 */
export function serviceability(
  r: ServiceableInput,
  at: Point,
): { ok: boolean; reason: NotServiceableReason | null; distance_km: number } {
  const distance_km = haversineKm(at, r);
  const off = (v: boolean | number | null | undefined) => v === false || v === 0;
  const reason: NotServiceableReason | null = off(r.is_active)
    ? 'INACTIVE'
    : distance_km > radiusOf(r)
      ? 'OUT_OF_DELIVERY_AREA'
      : off(r.is_open)
        ? 'CLOSED'
        : null;
  return { ok: reason === null, reason, distance_km };
}

/** Rough lat/lng box around a point, used to prefilter rows before the exact distance check. */
export function boundingBox(at: Point, km: number) {
  const dLat = km / 111.32;
  const dLng = km / (111.32 * Math.max(0.2, Math.cos((at.lat * Math.PI) / 180)));
  return [at.lat - dLat, at.lat + dLat, at.lng - dLng, at.lng + dLng] as const;
}

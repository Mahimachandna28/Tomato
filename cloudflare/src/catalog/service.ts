import type { Config } from '../env';
import { AppError } from '../http/errors';
import { parseJson } from '../lib/db';
import { CATALOG, customization, type OptionGroup } from './data';
import { CITIES } from './india/cities';

/** Default delivery radius for a restaurant without its own (migration 0007 default). */
export const SERVICE_RADIUS_KM = 12;
/** Largest radius any restaurant may have: bounds the nearby-restaurant query. */
export const MAX_RADIUS_KM = 50;

interface RestaurantRow {
  id: string;
  name: string;
  address: string | null;
  lat: number;
  lng: number;
  prep_minutes: number;
  is_open: number;
  slug: string;
  cuisines: string;
  categories: string;
  rating: number;
  rating_count: number;
  cost_for_two: number;
  delivery_fee: number;
  image: string;
  offer: string | null;
  veg_only: number;
  featured: number;
  sort: number;
  city: string | null;
  city_slug: string | null;
  state: string | null;
  locality: string | null;
  postcode: string | null;
  description: string | null;
  delivery_radius_km: number | null;
  opens_at: string | null;
  closes_at: string | null;
  is_active: number | null;
  is_demo: number | null;
}

export interface MenuItemRow {
  id: string;
  restaurant_id: string;
  slug: string;
  section: string;
  category: string;
  name: string;
  description: string;
  price: number;
  is_veg: number;
  image: string;
  rating: number;
  rating_count: number;
  bestseller: number;
  is_available: number;
  customization: string | null;
  prep_minutes: number | null;
  sort: number;
}

const RESTAURANT_SQL = `SELECT r.id, r.name, r.address, r.lat, r.lng, r.prep_minutes, r.is_open,
  p.slug, p.cuisines, p.categories, p.rating, p.rating_count, p.cost_for_two, p.delivery_fee, p.image, p.offer,
  p.veg_only, p.featured, p.sort, p.city, p.city_slug, p.state, p.locality, p.postcode, p.description,
  p.delivery_radius_km, p.opens_at, p.closes_at, p.is_active, p.is_demo
  FROM restaurant_profiles p JOIN restaurants r ON r.id = p.restaurant_id`;

const MENU_SQL = `SELECT id, restaurant_id, slug, section, category, name, description, price, is_veg, image, rating,
  rating_count, bestseller, is_available, customization, prep_minutes, sort FROM menu_items`;

export function haversineKm(a: { lat: number; lng: number }, b: { lat: number; lng: number }): number {
  const rad = Math.PI / 180;
  const dLat = (b.lat - a.lat) * rad;
  const dLng = (b.lng - a.lng) * rad;
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(a.lat * rad) * Math.cos(b.lat * rad) * Math.sin(dLng / 2) ** 2;
  return 2 * 6371 * Math.asin(Math.sqrt(h));
}

export function presentMenuItem(m: MenuItemRow) {
  return {
    id: m.id,
    slug: m.slug,
    restaurant_id: m.restaurant_id,
    section: m.section,
    category: m.category,
    name: m.name,
    description: m.description,
    price: m.price,
    is_veg: m.is_veg === 1,
    image: m.image,
    rating: m.rating,
    rating_count: m.rating_count,
    bestseller: m.bestseller === 1,
    is_available: m.is_available === 1,
    prep_minutes: m.prep_minutes,
    options: customization(m.customization) as OptionGroup[],
  };
}
export type MenuItemJson = ReturnType<typeof presentMenuItem>;

/** A restaurant's own delivery radius (km), or the default for rows created before migration 0007. */
export function radiusOf(r: { delivery_radius_km?: number | null }): number {
  return r.delivery_radius_km && r.delivery_radius_km > 0 ? r.delivery_radius_km : SERVICE_RADIUS_KM;
}

/** Does this restaurant deliver to the point? Same rule for the storefront list, the restaurant page and checkout. */
export function deliversTo(
  r: { lat: number; lng: number; delivery_radius_km?: number | null },
  at: { lat: number; lng: number },
) {
  return haversineKm(at, r) <= radiusOf(r);
}

/** The demo city closest to a point, for the "nothing delivers here yet" message. */
export function nearestCity(at: { lat: number; lng: number }) {
  let best: { slug: string; name: string; state: string; distance_km: number } | null = null;
  for (const c of CITIES) {
    for (const l of c.localities) {
      const d = haversineKm(at, l);
      if (!best || d < best.distance_km) best = { slug: c.slug, name: c.name, state: c.state, distance_km: d };
    }
  }
  return best && { ...best, distance_km: Math.round(best.distance_km) };
}

/** Rough lat/lng box around a point, used to prefilter restaurants before the exact distance check. */
function box(at: { lat: number; lng: number }, km: number) {
  const dLat = km / 111.32;
  const dLng = km / (111.32 * Math.max(0.2, Math.cos((at.lat * Math.PI) / 180)));
  return [at.lat - dLat, at.lat + dLat, at.lng - dLng, at.lng + dLng] as const;
}

function presentRestaurant(r: RestaurantRow, conf: Config, at: { lat: number; lng: number } | null) {
  const distance = at ? haversineKm(at, r) : null;
  const travel = distance === null ? 8 : ((distance * conf.roadDistanceFactor) / conf.riderSpeedKmph) * 60;
  const eta = Math.round(r.prep_minutes + travel + conf.handoverMinutes);
  return {
    id: r.id,
    slug: r.slug,
    name: r.name,
    address: r.address,
    lat: r.lat,
    lng: r.lng,
    is_open: r.is_open === 1,
    cuisines: parseJson<string[]>(r.cuisines, []),
    categories: parseJson<string[]>(r.categories, []),
    rating: r.rating,
    rating_count: r.rating_count,
    cost_for_two: r.cost_for_two,
    delivery_fee: r.delivery_fee,
    image: r.image,
    offer: r.offer,
    veg_only: r.veg_only === 1,
    featured: r.featured === 1,
    prep_minutes: r.prep_minutes,
    distance_km: distance === null ? null : Math.round(distance * 10) / 10,
    delivery_minutes: { min: eta, max: eta + 8 },
    delivery_radius_km: radiusOf(r),
    serviceable: r.is_active !== 0 && (distance === null || distance <= radiusOf(r)),
    is_active: r.is_active !== 0,
    is_demo: r.is_demo === 1,
    city: r.city,
    city_slug: r.city_slug,
    state: r.state,
    locality: r.locality,
    postcode: r.postcode,
    description: r.description,
    hours: r.opens_at && r.closes_at ? { opens: r.opens_at, closes: r.closes_at } : null,
  };
}
export type RestaurantJson = ReturnType<typeof presentRestaurant>;

export const catalogService = {
  /**
   * The storefront for a delivery point: only active restaurants whose own
   * delivery radius covers the point, nearest first (open ones before closed),
   * and only their dishes. Without a point (API clients that do not send one)
   * every active restaurant is returned, as before.
   */
  async all(db: D1Database, conf: Config, at: { lat: number; lng: number } | null) {
    let rows: RestaurantRow[];
    if (at) {
      const [s, n, w, e] = box(at, MAX_RADIUS_KM);
      rows = (
        await db
          .prepare(`${RESTAURANT_SQL} WHERE p.is_active = 1 AND r.lat BETWEEN ? AND ? AND r.lng BETWEEN ? AND ?`)
          .bind(s, n, w, e)
          .all<RestaurantRow>()
      ).results.filter((r) => deliversTo(r, at));
    } else {
      rows = (await db.prepare(`${RESTAURANT_SQL} WHERE p.is_active = 1 ORDER BY p.sort`).all<RestaurantRow>()).results;
    }
    const restaurants = rows.map((r) => presentRestaurant(r, conf, at));
    if (at) {
      restaurants.sort(
        (a, b) =>
          Number(b.is_open) - Number(a.is_open) ||
          (a.distance_km ?? 0) - (b.distance_km ?? 0) ||
          b.rating - a.rating ||
          a.slug.localeCompare(b.slug),
      );
    }
    const ids = restaurants.map((r) => r.id);
    const menu = ids.length
      ? (
          await db
            .prepare(`${MENU_SQL} WHERE restaurant_id IN (SELECT value FROM json_each(?)) ORDER BY restaurant_id, sort`)
            .bind(JSON.stringify(ids))
            .all<MenuItemRow>()
        ).results
      : [];
    const city = restaurants.find((r) => r.city)?.city ?? null;
    return {
      note: CATALOG._note,
      photos: CATALOG.photos,
      categories: CATALOG.categories,
      coupons: CATALOG.coupons,
      tax_rate_percent: CATALOG.tax_rate_percent,
      restaurants,
      items: menu.map(presentMenuItem),
      location: at
        ? {
            lat: at.lat,
            lng: at.lng,
            serviceable: restaurants.some((r) => r.is_open),
            restaurant_count: restaurants.length,
            city,
            nearest_city: restaurants.length ? null : nearestCity(at),
          }
        : null,
    };
  },

  async restaurant(db: D1Database, conf: Config, slug: string, at: { lat: number; lng: number } | null) {
    const r = await db.prepare(`${RESTAURANT_SQL} WHERE p.slug = ?`).bind(slug).first<RestaurantRow>();
    if (!r) throw AppError.notFound('Restaurant not found', 'RESTAURANT_NOT_FOUND');
    const menu = (await db.prepare(`${MENU_SQL} WHERE restaurant_id = ? ORDER BY sort`).bind(r.id).all<MenuItemRow>())
      .results;
    return { restaurant: presentRestaurant(r, conf, at), items: menu.map(presentMenuItem), photos: CATALOG.photos };
  },

  async profileFor(db: D1Database, conf: Config, restaurantId: string) {
    const r = await db.prepare(`${RESTAURANT_SQL} WHERE r.id = ?`).bind(restaurantId).first<RestaurantRow>();
    return r ? presentRestaurant(r, conf, null) : null;
  },

  async menuFor(db: D1Database, restaurantId: string) {
    return (await db.prepare(`${MENU_SQL} WHERE restaurant_id = ? ORDER BY sort`).bind(restaurantId).all<MenuItemRow>())
      .results;
  },
};

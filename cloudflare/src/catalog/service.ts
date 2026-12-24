import type { Config } from '../env';
import { AppError } from '../http/errors';
import { parseJson } from '../lib/db';
import { CATALOG, customization, liveCoupons, type OptionGroup } from './data';
import { CITIES } from './india/cities';
import { searchRecords } from './search-match';
import { boundingBox, haversineKm, MAX_RADIUS_KM, radiusOf, serviceability, type Point } from './serviceability';

export { deliversTo, haversineKm, MAX_RADIUS_KM, radiusOf, SERVICE_RADIUS_KM, serviceability } from './serviceability';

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

/** Small square Pexels thumbnail (cropped, compressed) for a photo key; null when unknown. */
export function photoUrl(photo: string | null | undefined, size: number): string | null {
  const id = photo ? CATALOG.photos[photo] : undefined;
  return id
    ? `https://images.pexels.com/photos/${id}/pexels-photo-${id}.jpeg?auto=compress&cs=tinysrgb&w=${size}&h=${size}&fit=crop`
    : null;
}

function presentRestaurant(r: RestaurantRow, conf: Config, at: Point | null) {
  const distance = at ? haversineKm(at, r) : null;
  const svc = at ? serviceability(r, at) : null;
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
    // can it take an order for this delivery point right now? (no point: active and open)
    serviceable: svc ? svc.ok : r.is_active !== 0 && r.is_open === 1,
    unavailable_reason: svc ? svc.reason : r.is_active === 0 ? 'INACTIVE' : r.is_open === 1 ? null : 'CLOSED',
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
   * Restaurants that can take an order for delivery to `at` right now (active,
   * open, and the point inside their own radius), nearest first. This is the
   * one list the storefront, search and checkout agree on.
   */
  async serviceableAt(db: D1Database, conf: Config, at: Point) {
    const [s, n, w, e] = boundingBox(at, MAX_RADIUS_KM);
    const rows = (
      await db
        .prepare(`${RESTAURANT_SQL} WHERE p.is_active = 1 AND r.lat BETWEEN ? AND ? AND r.lng BETWEEN ? AND ?`)
        .bind(s, n, w, e)
        .all<RestaurantRow>()
    ).results.filter((r) => serviceability(r, at).ok);
    return rows
      .map((r) => presentRestaurant(r, conf, at))
      .sort(
        (a, b) => (a.distance_km ?? 0) - (b.distance_km ?? 0) || b.rating - a.rating || a.slug.localeCompare(b.slug),
      );
  },

  async menusOf(db: D1Database, ids: string[]) {
    return ids.length
      ? (
          await db
            .prepare(`${MENU_SQL} WHERE restaurant_id IN (SELECT value FROM json_each(?)) ORDER BY restaurant_id, sort`)
            .bind(JSON.stringify(ids))
            .all<MenuItemRow>()
        ).results
      : [];
  },

  /**
   * The storefront for a delivery point: only the restaurants that can deliver
   * there now (see serviceableAt) and only their dishes. Without a point (API
   * clients that do not send one) every active restaurant is returned, as before.
   */
  async all(db: D1Database, conf: Config, at: Point | null) {
    const restaurants = at
      ? await this.serviceableAt(db, conf, at)
      : (await db.prepare(`${RESTAURANT_SQL} WHERE p.is_active = 1 ORDER BY p.sort`).all<RestaurantRow>()).results.map(
          (r) => presentRestaurant(r, conf, null),
        );
    const ids = restaurants.map((r) => r.id);
    const menu = await this.menusOf(db, ids);
    const city = restaurants.find((r) => r.city)?.city ?? null;
    return {
      note: CATALOG._note,
      photos: CATALOG.photos,
      categories: CATALOG.categories,
      coupons: liveCoupons(),
      tax_rate_percent: CATALOG.tax_rate_percent,
      restaurants,
      items: menu.map(presentMenuItem),
      location: at
        ? {
            lat: at.lat,
            lng: at.lng,
            serviceable: restaurants.length > 0,
            restaurant_count: restaurants.length,
            city,
            nearest_city: restaurants.length ? null : nearestCity(at),
          }
        : null,
    };
  },

  /**
   * Food search for a delivery point: dishes, restaurants and categories, only
   * from restaurants that can deliver there now. Ranking: see search-match.ts.
   */
  async search(db: D1Database, conf: Config, at: Point, q: string, limit: number) {
    const restaurants = await this.serviceableAt(db, conf, at);
    const items = (
      await this.menusOf(
        db,
        restaurants.map((r) => r.id),
      )
    ).map(presentMenuItem);
    const hits = searchRecords({ restaurants, items, categories: CATALOG.categories }, q);
    const byId = new Map(restaurants.map((r) => [r.id, r]));
    const catName = new Map(CATALOG.categories.map((c) => [c.slug, c.name]));
    const thumb = (photo: string | null) => photoUrl(photo, 112);
    return {
      query: q,
      location: { lat: at.lat, lng: at.lng, restaurant_count: restaurants.length },
      dishes: hits.items.slice(0, limit).map((i) => {
        const r = byId.get(i.restaurant_id)!;
        return {
          id: i.id,
          slug: i.slug,
          name: i.name,
          price: i.price,
          is_veg: i.is_veg,
          is_available: i.is_available,
          category: i.category,
          category_name: catName.get(i.category) ?? null,
          image: i.image,
          thumb_url: thumb(i.image),
          restaurant: {
            id: r.id,
            slug: r.slug,
            name: r.name,
            cuisines: r.cuisines,
            distance_km: r.distance_km,
            delivery_minutes: r.delivery_minutes,
          },
        };
      }),
      restaurants: hits.restaurants.slice(0, Math.min(5, limit)).map((r) => ({
        id: r.id,
        slug: r.slug,
        name: r.name,
        cuisines: r.cuisines,
        rating: r.rating,
        distance_km: r.distance_km,
        delivery_minutes: r.delivery_minutes,
        veg_only: r.veg_only,
        image: r.image,
        thumb_url: thumb(r.image),
      })),
      categories: hits.categories.slice(0, 4).map((c) => ({ slug: c.slug, name: c.name, thumb_url: thumb(c.photo) })),
      total: { dishes: hits.items.length, restaurants: hits.restaurants.length },
    };
  },

  async restaurant(db: D1Database, conf: Config, slug: string, at: Point | null) {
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

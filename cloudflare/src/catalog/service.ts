import type { Config } from '../env';
import { AppError } from '../http/errors';
import { parseJson } from '../lib/db';
import { CATALOG, customization, type OptionGroup } from './data';

/** Restaurants farther than this from the delivery point are shown as not serviceable. */
export const SERVICE_RADIUS_KM = 12;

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
  sort: number;
}

const RESTAURANT_SQL = `SELECT r.id, r.name, r.address, r.lat, r.lng, r.prep_minutes, r.is_open,
  p.slug, p.cuisines, p.categories, p.rating, p.rating_count, p.cost_for_two, p.delivery_fee, p.image, p.offer,
  p.veg_only, p.featured, p.sort
  FROM restaurant_profiles p JOIN restaurants r ON r.id = p.restaurant_id`;

const MENU_SQL = `SELECT id, restaurant_id, slug, section, category, name, description, price, is_veg, image, rating,
  rating_count, bestseller, is_available, customization, sort FROM menu_items`;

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
    options: customization(m.customization) as OptionGroup[],
  };
}
export type MenuItemJson = ReturnType<typeof presentMenuItem>;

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
    serviceable: distance === null || distance <= SERVICE_RADIUS_KM,
  };
}
export type RestaurantJson = ReturnType<typeof presentRestaurant>;

export const catalogService = {
  /** Whole storefront in one response (12 restaurants, ~90 dishes): the client filters and searches locally. */
  async all(db: D1Database, conf: Config, at: { lat: number; lng: number } | null) {
    const [rests, menu] = await db.batch([
      db.prepare(`${RESTAURANT_SQL} ORDER BY p.sort`),
      db.prepare(`${MENU_SQL} ORDER BY restaurant_id, sort`),
    ]);
    return {
      note: CATALOG._note,
      photos: CATALOG.photos,
      categories: CATALOG.categories,
      coupons: CATALOG.coupons,
      tax_rate_percent: CATALOG.tax_rate_percent,
      restaurants: (rests!.results as unknown as RestaurantRow[]).map((r) => presentRestaurant(r, conf, at)),
      items: (menu!.results as unknown as MenuItemRow[]).map(presentMenuItem),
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

import { hashPassword } from '../auth/password';
import type { Config } from '../env';
import { dbNow } from '../lib/db';
import { CATALOG } from './data';
import { cityBySlug } from './india/cities';
import { indiaRestaurants, stableUuid } from './india/plan';

/** Public password of the demo accounts (same as scripts/seed-sql.mjs). */
export const DEMO_PASSWORD = 'Password123!';

/** One restaurant as the seed writes it (legacy Delhi set and generated India set). */
export interface SeedRow {
  id: string;
  user_id: string;
  email: string;
  slug: string;
  name: string;
  address: string;
  lat: number;
  lng: number;
  prep_minutes: number;
  city: string;
  city_slug: string;
  state: string;
  locality: string;
  postcode: string | null;
  description: string;
  cuisines: string[];
  categories: string[];
  rating: number;
  rating_count: number;
  cost_for_two: number;
  delivery_fee: number;
  photo: string;
  offer: string;
  veg_only: boolean;
  featured: boolean;
  delivery_radius_km: number;
  opens_at: string;
  closes_at: string;
  is_active: boolean;
  sort: number;
  items: {
    id: string;
    slug: string;
    section: string;
    category: string;
    name: string;
    description: string;
    price: number;
    veg: boolean;
    photo: string;
    rating: number;
    rating_count: number;
    bestseller: boolean;
    available: boolean;
    prep_minutes: number;
    customization: string | null;
  }[];
}

/** Legacy central-Delhi radius: every one of the 12 original restaurants still reaches Connaught Place. */
const LEGACY_RADIUS_KM = 10;

/** The full demo catalogue: the 12 original central-Delhi restaurants followed by the India set. */
export function seedRows(): SeedRow[] {
  const delhi = cityBySlug.get('delhi-ncr')!;
  const legacy: SeedRow[] = CATALOG.restaurants.map((r, sort) => {
    const locality = r.address.split(',')[0]!.trim();
    return {
      id: stableUuid(`tomato-restaurant:${r.slug}`),
      user_id: stableUuid(`tomato-user:${r.email}`),
      email: r.email,
      slug: r.slug,
      name: r.name,
      address: r.address,
      lat: r.lat,
      lng: r.lng,
      prep_minutes: r.prep_minutes,
      city: delhi.name,
      city_slug: delhi.slug,
      state: delhi.state,
      locality,
      postcode: null,
      description: `${r.cuisines.join(', ')} in ${locality}, central Delhi.`,
      cuisines: r.cuisines,
      categories: r.categories,
      rating: r.rating,
      rating_count: r.rating_count,
      cost_for_two: r.cost_for_two,
      delivery_fee: r.delivery_fee,
      photo: r.photo,
      offer: r.offer,
      veg_only: r.veg_only,
      featured: r.featured,
      delivery_radius_km: LEGACY_RADIUS_KM,
      opens_at: '10:00',
      closes_at: '23:30',
      is_active: true,
      sort,
      items: r.items.map((it) => ({
        id: stableUuid(`tomato-item:${r.slug}:${it.slug}`),
        slug: it.slug,
        section: it.section,
        category: it.category,
        name: it.name,
        description: it.description,
        price: it.price,
        veg: it.veg,
        photo: it.photo,
        rating: it.rating,
        rating_count: it.rating_count,
        bestseller: it.bestseller,
        available: true,
        prep_minutes: Math.max(5, Math.round(r.prep_minutes * 0.7)),
        customization: it.customization,
      })),
    };
  });
  const base = legacy.length;
  const india: SeedRow[] = indiaRestaurants().map((r, i) => ({ ...r, sort: base + i }));
  return [...legacy, ...india];
}

const j = (field: string) => `json_extract(e.value, '$.${field}')`;

/** Statements that upsert one group of restaurants (one city) from a JSON payload. */
function upserts(db: D1Database, rows: SeedRow[], hash: string, now: number): D1PreparedStatement[] {
  const restaurants = JSON.stringify(
    rows.map((r) => ({
      id: r.id,
      user_id: r.user_id,
      email: r.email,
      slug: r.slug,
      name: r.name,
      address: r.address,
      lat: r.lat,
      lng: r.lng,
      prep: r.prep_minutes,
      city: r.city,
      city_slug: r.city_slug,
      state: r.state,
      locality: r.locality,
      postcode: r.postcode,
      description: r.description,
      cuisines: JSON.stringify(r.cuisines),
      categories: JSON.stringify(r.categories),
      rating: r.rating,
      rating_count: r.rating_count,
      cost_for_two: r.cost_for_two,
      delivery_fee: r.delivery_fee,
      photo: r.photo,
      offer: r.offer,
      veg_only: r.veg_only ? 1 : 0,
      featured: r.featured ? 1 : 0,
      radius: r.delivery_radius_km,
      opens: r.opens_at,
      closes: r.closes_at,
      active: r.is_active ? 1 : 0,
      sort: r.sort,
    })),
  );
  const items = JSON.stringify(
    rows.flatMap((r) =>
      r.items.map((it, sort) => ({
        id: it.id,
        email: r.email,
        slug: it.slug,
        section: it.section,
        category: it.category,
        name: it.name,
        description: it.description,
        price: it.price,
        veg: it.veg ? 1 : 0,
        photo: it.photo,
        rating: it.rating,
        rating_count: it.rating_count,
        bestseller: it.bestseller ? 1 : 0,
        available: it.available ? 1 : 0,
        prep: it.prep_minutes,
        customization: it.customization,
        sort,
      })),
    ),
  );
  // Restaurants are found through their partner account (email), so the 12 original
  // restaurants keep the ids they were created with. Only demo accounts match: real
  // partner accounts use other emails and are never touched.
  const owner = `JOIN users u ON u.email = ${j('email')} AND u.role = 'restaurant'
                 JOIN restaurants r ON r.user_id = u.id`;
  return [
    db
      .prepare(
        `INSERT INTO users (id, email, password_hash, role, name, created_at, updated_at)
         SELECT ${j('user_id')}, ${j('email')}, ?1, 'restaurant', ${j('name')}, ?2, ?2 FROM json_each(?3) e WHERE true
         ON CONFLICT (email) DO NOTHING`,
      )
      .bind(hash, now, restaurants),
    // Name, address and position are catalogue data; is_open and prep_minutes belong to
    // the partner (dashboard) and are only set when the restaurant is first created.
    db
      .prepare(
        `INSERT INTO restaurants (id, user_id, name, address, lat, lng, prep_minutes, created_at, updated_at)
         SELECT ${j('id')}, u.id, ${j('name')}, ${j('address')}, ${j('lat')}, ${j('lng')}, ${j('prep')}, ?1, ?1
           FROM json_each(?2) e JOIN users u ON u.email = ${j('email')} AND u.role = 'restaurant' WHERE true
         ON CONFLICT (user_id) DO UPDATE SET name = excluded.name, address = excluded.address,
           lat = excluded.lat, lng = excluded.lng, updated_at = excluded.updated_at
         WHERE restaurants.name IS NOT excluded.name OR restaurants.address IS NOT excluded.address
            OR restaurants.lat IS NOT excluded.lat OR restaurants.lng IS NOT excluded.lng`,
      )
      .bind(now, restaurants),
    db
      .prepare(
        `INSERT INTO restaurant_profiles
           (restaurant_id, slug, cuisines, categories, rating, rating_count, cost_for_two, delivery_fee, image, offer,
            veg_only, featured, sort, city, city_slug, state, locality, postcode, description, delivery_radius_km,
            opens_at, closes_at, is_active, is_demo, created_at, updated_at)
         SELECT r.id, ${j('slug')}, ${j('cuisines')}, ${j('categories')}, ${j('rating')}, ${j('rating_count')},
                ${j('cost_for_two')}, ${j('delivery_fee')}, ${j('photo')}, ${j('offer')}, ${j('veg_only')},
                ${j('featured')}, ${j('sort')}, ${j('city')}, ${j('city_slug')}, ${j('state')}, ${j('locality')},
                ${j('postcode')}, ${j('description')}, ${j('radius')}, ${j('opens')}, ${j('closes')}, ${j('active')},
                1, ?1, ?1
           FROM json_each(?2) e ${owner} WHERE true
         ON CONFLICT (restaurant_id) DO UPDATE SET
           cuisines = excluded.cuisines, categories = excluded.categories, rating = excluded.rating,
           rating_count = excluded.rating_count, cost_for_two = excluded.cost_for_two,
           delivery_fee = excluded.delivery_fee, image = excluded.image, offer = excluded.offer,
           veg_only = excluded.veg_only, featured = excluded.featured, sort = excluded.sort, city = excluded.city,
           city_slug = excluded.city_slug, state = excluded.state, locality = excluded.locality,
           postcode = excluded.postcode, description = excluded.description,
           delivery_radius_km = excluded.delivery_radius_km, opens_at = excluded.opens_at,
           closes_at = excluded.closes_at, is_active = excluded.is_active, is_demo = 1,
           updated_at = excluded.updated_at`,
      )
      .bind(now, restaurants),
    // Menu edits made by the partner (name, description, price, availability,
    // bestseller) survive a re-seed: only catalogue metadata is refreshed.
    db
      .prepare(
        `INSERT INTO menu_items
           (id, restaurant_id, slug, section, category, name, description, price, is_veg, image, rating, rating_count,
            bestseller, is_available, customization, prep_minutes, sort, created_at, updated_at)
         SELECT ${j('id')}, r.id, ${j('slug')}, ${j('section')}, ${j('category')}, ${j('name')}, ${j('description')},
                ${j('price')}, ${j('veg')}, ${j('photo')}, ${j('rating')}, ${j('rating_count')}, ${j('bestseller')},
                ${j('available')}, ${j('customization')}, ${j('prep')}, ${j('sort')}, ?1, ?1
           FROM json_each(?2) e ${owner} WHERE true
         ON CONFLICT (restaurant_id, slug) DO UPDATE SET
           section = excluded.section, category = excluded.category, is_veg = excluded.is_veg,
           image = excluded.image, customization = excluded.customization, prep_minutes = excluded.prep_minutes,
           sort = excluded.sort`,
      )
      .bind(now, items),
  ];
}

async function counts(db: D1Database) {
  const row = await db
    .prepare(
      `SELECT (SELECT COUNT(*) FROM users WHERE role = 'restaurant') AS accounts,
              (SELECT COUNT(*) FROM restaurant_profiles) AS profiles,
              (SELECT COUNT(*) FROM menu_items) AS items`,
    )
    .first<{ accounts: number; profiles: number; items: number }>();
  return row ?? { accounts: 0, profiles: 0, items: 0 };
}

/**
 * Loads the demo catalogue into D1: the 12 central-Delhi restaurants plus the
 * India-wide set (see india/). Deterministic and idempotent:
 *  - every row has a stable id/slug, and each statement is an upsert, so running
 *    the seed again creates nothing new;
 *  - existing partner accounts keep their password, and partner-owned fields
 *    (menu prices, availability, open/closed, prep time) are never overwritten;
 *  - customers, orders, payments, riders and evaluator data are not touched.
 * `city` limits the run to one city slug (for adding a city later).
 */
export async function seedCatalog(db: D1Database, conf: Config, opts: { city?: string } = {}) {
  const rows = seedRows().filter((r) => !opts.city || r.city_slug === opts.city);
  const before = await counts(db);
  const now = await dbNow(db);
  // Only new accounts use this hash (ON CONFLICT DO NOTHING keeps existing passwords).
  const hash = await hashPassword(DEMO_PASSWORD, conf.pbkdf2Iterations);
  const groups = new Map<string, SeedRow[]>();
  for (const r of rows) groups.set(r.city_slug, [...(groups.get(r.city_slug) ?? []), r]);
  for (const group of groups.values()) {
    // Chunks keep each JSON payload well inside D1's limits.
    for (let i = 0; i < group.length; i += 15) await db.batch(upserts(db, group.slice(i, i + 15), hash, now));
  }
  const after = await counts(db);
  return {
    restaurants: rows.length,
    menu_items: rows.reduce((n, r) => n + r.items.length, 0),
    cities: groups.size,
    accounts_created: after.accounts - before.accounts,
    profiles_created: after.profiles - before.profiles,
    items_created: after.items - before.items,
  };
}

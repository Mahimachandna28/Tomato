import { hashPassword } from '../auth/password';
import type { Config } from '../env';
import { dbNow, uuid } from '../lib/db';
import { CATALOG } from './data';

/** Public password of the demo accounts (same as scripts/seed-sql.mjs). */
export const DEMO_PASSWORD = 'Password123!';

/**
 * Loads the demo catalogue into D1. Idempotent: creates missing restaurant
 * accounts (restaurant1..12@tomato.local), then inserts profiles and menu
 * items that do not exist yet. Existing rows are left alone, so menu edits
 * made by restaurants survive a re-seed.
 */
export async function seedCatalog(db: D1Database, conf: Config) {
  const now = await dbNow(db);
  let accounts = 0;
  let profiles = 0;
  let items = 0;
  let demoHash: string | null = null;
  for (const [sort, r] of CATALOG.restaurants.entries()) {
    let rest = await db
      .prepare('SELECT r.id FROM restaurants r JOIN users u ON u.id = r.user_id WHERE u.email = ?')
      .bind(r.email)
      .first<{ id: string }>();
    if (!rest) {
      demoHash ??= await hashPassword(DEMO_PASSWORD, conf.pbkdf2Iterations);
      const userId = uuid();
      const id = uuid();
      await db.batch([
        db
          .prepare(
            `INSERT OR IGNORE INTO users (id, email, password_hash, role, name, created_at, updated_at)
             VALUES (?, ?, ?, 'restaurant', ?, ?, ?)`,
          )
          .bind(userId, r.email, demoHash, r.name, now, now),
        db
          .prepare(
            `INSERT INTO restaurants (id, user_id, name, address, lat, lng, prep_minutes, created_at, updated_at)
             SELECT ?, u.id, ?, ?, ?, ?, ?, ?, ? FROM users u
              WHERE u.email = ? AND u.role = 'restaurant' AND NOT EXISTS (SELECT 1 FROM restaurants x WHERE x.user_id = u.id)`,
          )
          .bind(id, r.name, r.address, r.lat, r.lng, r.prep_minutes, now, now, r.email),
      ]);
      rest = await db
        .prepare('SELECT r.id FROM restaurants r JOIN users u ON u.id = r.user_id WHERE u.email = ?')
        .bind(r.email)
        .first<{ id: string }>();
      if (!rest) throw new Error(`could not create restaurant ${r.email}`);
      accounts++;
    }
    const res = await db.batch([
      db
        .prepare(
          `INSERT OR IGNORE INTO restaurant_profiles
             (restaurant_id, slug, cuisines, categories, rating, rating_count, cost_for_two, delivery_fee, image, offer, veg_only, featured, sort, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .bind(
          rest.id,
          r.slug,
          JSON.stringify(r.cuisines),
          JSON.stringify(r.categories),
          r.rating,
          r.rating_count,
          r.cost_for_two,
          r.delivery_fee,
          r.photo,
          r.offer,
          r.veg_only ? 1 : 0,
          r.featured ? 1 : 0,
          sort,
          now,
          now,
        ),
      ...r.items.map((it, i) =>
        db
          .prepare(
            `INSERT OR IGNORE INTO menu_items
               (id, restaurant_id, slug, section, category, name, description, price, is_veg, image, rating, rating_count, bestseller, customization, sort, created_at, updated_at)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          )
          .bind(
            uuid(),
            rest.id,
            it.slug,
            it.section,
            it.category,
            it.name,
            it.description,
            it.price,
            it.veg ? 1 : 0,
            it.photo,
            it.rating,
            it.rating_count,
            it.bestseller ? 1 : 0,
            it.customization,
            i,
            now,
            now,
          ),
      ),
    ]);
    profiles += res[0]?.meta.changes ?? 0;
    items += res.slice(1).reduce((n, x) => n + (x.meta.changes ?? 0), 0);
  }
  return {
    restaurants: CATALOG.restaurants.length,
    accounts_created: accounts,
    profiles_created: profiles,
    items_created: items,
  };
}

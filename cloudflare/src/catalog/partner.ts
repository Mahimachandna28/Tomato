import { z } from 'zod';
import type { Config } from '../env';
import { AppError } from '../http/errors';
import { uuid } from '../lib/db';
import { CATALOG } from './data';
import { catalogService, presentMenuItem } from './service';

/** Restaurant dashboard: menu management, open/closed, statistics. */
export const MenuItemUpdateSchema = z
  .object({
    name: z.string().trim().min(2).max(80).optional(),
    description: z.string().trim().max(300).optional(),
    price: z.number().int().min(1).max(100_000).optional(),
    is_available: z.boolean().optional(),
    bestseller: z.boolean().optional(),
  })
  .refine((v) => Object.keys(v).length > 0, 'nothing to update');

export const MenuItemCreateSchema = z.object({
  name: z.string().trim().min(2).max(80),
  description: z.string().trim().max(300).default(''),
  section: z.string().trim().min(1).max(40),
  category: z.string().refine((c) => CATALOG.categories.some((x) => x.slug === c), 'unknown category'),
  price: z.number().int().min(1).max(100_000),
  is_veg: z.boolean(),
  image: z.string().refine((p) => p in CATALOG.photos, 'unknown photo'),
});

export const RestaurantSettingsSchema = z
  .object({ is_open: z.boolean().optional(), prep_minutes: z.number().int().min(5).max(90).optional() })
  .refine((v) => Object.keys(v).length > 0, 'nothing to update');

const slugify = (s: string) =>
  s
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-|-$/g, '')
    .slice(0, 60);

export const partnerService = {
  async menu(db: D1Database, conf: Config, restaurantId: string) {
    const [profile, rows] = await Promise.all([
      catalogService.profileFor(db, conf, restaurantId),
      catalogService.menuFor(db, restaurantId),
    ]);
    const base = await db
      .prepare('SELECT id, name, address, is_open, prep_minutes FROM restaurants WHERE id = ?')
      .bind(restaurantId)
      .first<{ id: string; name: string; address: string | null; is_open: number; prep_minutes: number }>();
    if (!base) throw AppError.notFound('Restaurant not found', 'RESTAURANT_NOT_FOUND');
    return {
      restaurant: { ...base, is_open: base.is_open === 1, profile },
      items: rows.map(presentMenuItem),
      photos: CATALOG.photos,
      categories: CATALOG.categories,
    };
  },

  async updateItem(db: D1Database, restaurantId: string, itemId: string, input: z.infer<typeof MenuItemUpdateSchema>) {
    const sets: string[] = [];
    const args: unknown[] = [];
    if (input.name !== undefined) (sets.push('name = ?'), args.push(input.name));
    if (input.description !== undefined) (sets.push('description = ?'), args.push(input.description));
    if (input.price !== undefined) (sets.push('price = ?'), args.push(input.price));
    if (input.is_available !== undefined) (sets.push('is_available = ?'), args.push(input.is_available ? 1 : 0));
    if (input.bestseller !== undefined) (sets.push('bestseller = ?'), args.push(input.bestseller ? 1 : 0));
    const r = await db
      .prepare(`UPDATE menu_items SET ${sets.join(', ')}, updated_at = ? WHERE id = ? AND restaurant_id = ?`)
      .bind(...args, Date.now(), itemId, restaurantId)
      .run();
    if (!r.meta.changes) throw AppError.notFound('Menu item not found', 'MENU_ITEM_NOT_FOUND');
    const row = (await catalogService.menuFor(db, restaurantId)).find((m) => m.id === itemId)!;
    return presentMenuItem(row);
  },

  async createItem(db: D1Database, restaurantId: string, input: z.infer<typeof MenuItemCreateSchema>) {
    const id = uuid();
    const now = Date.now();
    const sort = await db
      .prepare('SELECT COALESCE(MAX(sort), 0) + 1 AS n FROM menu_items WHERE restaurant_id = ?')
      .bind(restaurantId)
      .first<{ n: number }>();
    try {
      await db
        .prepare(
          `INSERT INTO menu_items (id, restaurant_id, slug, section, category, name, description, price, is_veg, image, rating, rating_count, sort, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, 0, ?, ?, ?)`,
        )
        .bind(
          id,
          restaurantId,
          `${slugify(input.name)}-${id.slice(0, 4)}`,
          input.section,
          input.category,
          input.name,
          input.description,
          input.price,
          input.is_veg ? 1 : 0,
          input.image,
          sort?.n ?? 1,
          now,
          now,
        )
        .run();
    } catch (err) {
      if (String(err).includes('FOREIGN KEY')) throw AppError.notFound('Restaurant not found', 'RESTAURANT_NOT_FOUND');
      throw err;
    }
    const row = (await catalogService.menuFor(db, restaurantId)).find((m) => m.id === id)!;
    return presentMenuItem(row);
  },

  async settings(db: D1Database, restaurantId: string, input: z.infer<typeof RestaurantSettingsSchema>) {
    const sets: string[] = [];
    const args: unknown[] = [];
    if (input.is_open !== undefined) (sets.push('is_open = ?'), args.push(input.is_open ? 1 : 0));
    if (input.prep_minutes !== undefined) (sets.push('prep_minutes = ?'), args.push(input.prep_minutes));
    const r = await db
      .prepare(`UPDATE restaurants SET ${sets.join(', ')}, updated_at = ? WHERE id = ?`)
      .bind(...args, Date.now(), restaurantId)
      .run();
    if (!r.meta.changes) throw AppError.notFound('Restaurant not found', 'RESTAURANT_NOT_FOUND');
    const row = await db
      .prepare('SELECT id, name, is_open, prep_minutes FROM restaurants WHERE id = ?')
      .bind(restaurantId)
      .first<{ id: string; name: string; is_open: number; prep_minutes: number }>();
    return { ...row!, is_open: row!.is_open === 1 };
  },

  async stats(db: D1Database, restaurantId: string) {
    // Midnight in India (UTC+5:30), as epoch milliseconds.
    const ist = 5.5 * 3600_000;
    const since = Math.floor((Date.now() + ist) / 86_400_000) * 86_400_000 - ist;
    const [totals, today, byStatus, top] = await db.batch([
      db
        .prepare(
          `SELECT COUNT(*) AS orders,
                  COALESCE(SUM(CASE WHEN payment_status = 'SUCCEEDED' AND status <> 'CANCELLED' THEN total END), 0) AS revenue,
                  SUM(CASE WHEN status = 'DELIVERED' THEN 1 ELSE 0 END) AS delivered,
                  AVG(CASE WHEN ready_at IS NOT NULL AND accepted_at IS NOT NULL THEN (ready_at - accepted_at) / 60000.0 END) AS avg_prep_minutes
             FROM orders WHERE restaurant_id = ?`,
        )
        .bind(restaurantId),
      db
        .prepare(
          `SELECT COUNT(*) AS orders,
                  COALESCE(SUM(CASE WHEN payment_status = 'SUCCEEDED' AND status <> 'CANCELLED' THEN total END), 0) AS revenue
             FROM orders WHERE restaurant_id = ? AND created_at >= ?`,
        )
        .bind(restaurantId, since),
      db.prepare('SELECT status, COUNT(*) AS n FROM orders WHERE restaurant_id = ? GROUP BY status').bind(restaurantId),
      db
        .prepare(
          `SELECT i.name, SUM(i.quantity) AS qty FROM order_items i JOIN orders o ON o.id = i.order_id
            WHERE o.restaurant_id = ? AND o.status <> 'CANCELLED' AND i.name NOT LIKE 'Delivery fee%' AND i.name NOT LIKE 'Taxes%'
            GROUP BY i.name ORDER BY qty DESC LIMIT 5`,
        )
        .bind(restaurantId),
    ]);
    const t = totals!.results[0] as {
      orders: number;
      revenue: number;
      delivered: number;
      avg_prep_minutes: number | null;
    };
    const d = today!.results[0] as { orders: number; revenue: number };
    return {
      all_time: { orders: t.orders, revenue: t.revenue, delivered: t.delivered ?? 0 },
      today: { orders: d.orders, revenue: d.revenue, timezone: 'Asia/Kolkata' },
      avg_prep_minutes: t.avg_prep_minutes === null ? null : Math.round(t.avg_prep_minutes * 10) / 10,
      by_status: Object.fromEntries((byStatus!.results as { status: string; n: number }[]).map((r) => [r.status, r.n])),
      top_items: top!.results as { name: string; qty: number }[],
    };
  },
};

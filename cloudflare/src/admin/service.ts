import type { Config } from '../env';
import { AppError } from '../http/errors';
import { NOW_MS } from '../lib/db';

/** Read-mostly admin views for the operations dashboard. */
export const adminService = {
  async overview(db: D1Database, conf: Config) {
    const dayAgo = Date.now() - 86_400_000;
    const [roles, statuses, revenue, payments, riders, delivery, attempts] = await db.batch([
      db.prepare('SELECT role, COUNT(*) AS n FROM users GROUP BY role'),
      db.prepare('SELECT status, COUNT(*) AS n FROM orders GROUP BY status'),
      db
        .prepare(
          `SELECT COALESCE(SUM(total), 0) AS total, COUNT(*) AS paid_orders,
                  COALESCE(SUM(CASE WHEN paid_at >= ? THEN total END), 0) AS last_24h,
                  COALESCE(AVG(total), 0) AS avg_order_value
             FROM orders WHERE payment_status = 'SUCCEEDED' AND status <> 'CANCELLED'`,
        )
        .bind(dayAgo),
      db.prepare('SELECT status, COUNT(*) AS n, COALESCE(SUM(amount), 0) AS amount FROM payments GROUP BY status'),
      db
        .prepare(
          `SELECT COUNT(*) AS total,
                  SUM(CASE WHEN status = 'ONLINE' AND last_seen_at >= ${NOW_MS} - ? THEN 1 ELSE 0 END) AS online,
                  SUM(active_count) AS active_deliveries
             FROM riders`,
        )
        .bind(conf.riderOfflineAfterSeconds * 1000),
      db
        .prepare(
          `SELECT COUNT(*) AS delivered, AVG((delivered_at - created_at) / 60000.0) AS avg_minutes,
                SUM(CASE WHEN delivered_at - created_at <= ? THEN 1 ELSE 0 END) AS on_time
           FROM orders WHERE status = 'DELIVERED' AND delivered_at IS NOT NULL`,
        )
        .bind(conf.deliverySlaMinutes * 60_000),
      db.prepare('SELECT mode, status, COUNT(*) AS n FROM payment_attempts GROUP BY mode, status'),
    ]);
    const rows = <T>(r: D1Result | undefined) => (r?.results ?? []) as T[];
    const d = rows<{ delivered: number; avg_minutes: number | null; on_time: number | null }>(delivery)[0]!;
    return {
      users: Object.fromEntries(rows<{ role: string; n: number }>(roles).map((r) => [r.role, r.n])),
      orders: Object.fromEntries(rows<{ status: string; n: number }>(statuses).map((r) => [r.status, r.n])),
      revenue: rows<Record<string, number>>(revenue)[0],
      payments: rows<{ status: string; n: number; amount: number }>(payments),
      card_payments: rows<{ mode: string; status: string; n: number }>(attempts),
      riders: rows<Record<string, number>>(riders)[0],
      delivery: {
        delivered: d.delivered,
        avg_minutes: d.avg_minutes === null ? null : Math.round(d.avg_minutes * 10) / 10,
        on_time_rate: d.delivered ? Math.round(((d.on_time ?? 0) / d.delivered) * 1000) / 10 : null,
        sla_minutes: conf.deliverySlaMinutes,
      },
    };
  },

  async customers(db: D1Database, limit: number) {
    return (
      await db
        .prepare(
          `SELECT c.id, u.name, u.email, c.phone, u.created_at,
                  (SELECT COUNT(*) FROM orders o WHERE o.customer_id = c.id) AS orders,
                  (SELECT COALESCE(SUM(total), 0) FROM orders o WHERE o.customer_id = c.id AND o.payment_status = 'SUCCEEDED' AND o.status <> 'CANCELLED') AS spend
             FROM customers c JOIN users u ON u.id = c.user_id ORDER BY u.created_at DESC LIMIT ?`,
        )
        .bind(limit)
        .all()
    ).results;
  },

  async riders(db: D1Database, conf: Config, limit: number) {
    const rows = (
      await db
        .prepare(
          `SELECT r.id, r.name, u.email, r.status, r.capacity, r.active_count, r.last_seen_at, r.last_lat, r.last_lng,
                  (r.status = 'ONLINE' AND r.last_seen_at >= ${NOW_MS} - ?) AS online,
                  (SELECT COUNT(*) FROM orders o WHERE o.assigned_rider_id = r.id AND o.status = 'DELIVERED') AS deliveries
             FROM riders r JOIN users u ON u.id = r.user_id
            ORDER BY online DESC, r.last_seen_at DESC LIMIT ?`,
        )
        .bind(conf.riderOfflineAfterSeconds * 1000, limit)
        .all<Record<string, unknown>>()
    ).results;
    return rows.map((r) => ({ ...r, online: r.online === 1 }));
  },

  async restaurants(db: D1Database, limit: number) {
    const rows = (
      await db
        .prepare(
          `SELECT r.id, r.name, r.address, r.is_open, r.prep_minutes, u.email, p.slug, p.rating,
                  (SELECT COUNT(*) FROM orders o WHERE o.restaurant_id = r.id) AS orders,
                  (SELECT COALESCE(SUM(total), 0) FROM orders o WHERE o.restaurant_id = r.id AND o.payment_status = 'SUCCEEDED' AND o.status <> 'CANCELLED') AS revenue
             FROM restaurants r JOIN users u ON u.id = r.user_id LEFT JOIN restaurant_profiles p ON p.restaurant_id = r.id
            ORDER BY (p.slug IS NULL), p.sort, r.created_at DESC LIMIT ?`,
        )
        .bind(limit)
        .all<Record<string, unknown>>()
    ).results;
    return rows.map((r) => ({ ...r, is_open: r.is_open === 1, storefront: r.slug !== null }));
  },

  async setRestaurantOpen(db: D1Database, id: string, open: boolean) {
    const r = await db
      .prepare('UPDATE restaurants SET is_open = ?, updated_at = ? WHERE id = ?')
      .bind(open ? 1 : 0, Date.now(), id)
      .run();
    if (!r.meta.changes) throw AppError.notFound('Restaurant not found', 'RESTAURANT_NOT_FOUND');
    return { id, is_open: open };
  },

  async payments(db: D1Database, limit: number) {
    return (
      await db
        .prepare(
          `SELECT p.order_id, p.amount, p.status, p.provider_event_id, p.succeeded_at, p.failed_at, p.created_at,
                  o.status AS order_status, r.name AS restaurant,
                  (SELECT a.mode || ':' || a.status FROM payment_attempts a WHERE a.order_id = p.order_id ORDER BY a.created_at DESC LIMIT 1) AS card_attempt
             FROM payments p JOIN orders o ON o.id = p.order_id JOIN restaurants r ON r.id = o.restaurant_id
            ORDER BY p.created_at DESC LIMIT ?`,
        )
        .bind(limit)
        .all()
    ).results;
  },
};

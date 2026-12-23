import { iso } from '../lib/db';

/** Joined order row (order + restaurant + assigned rider). */
export interface OrderRow {
  id: string;
  customer_id: string;
  restaurant_id: string;
  status: string;
  total: number;
  currency: string;
  payment_status: string;
  dispatch_status: string;
  dispatch_attempts: number;
  delivery_lat: number;
  delivery_lng: number;
  delivery_address: string | null;
  notes: string | null;
  assigned_rider_id: string | null;
  batch_id: string | null;
  cancel_reason: string | null;
  cancelled_by: string | null;
  paid_at: number | null;
  accepted_at: number | null;
  ready_at: number | null;
  assigned_at: number | null;
  picked_up_at: number | null;
  delivered_at: number | null;
  cancelled_at: number | null;
  created_at: number;
  updated_at: number;
  restaurant_name: string;
  restaurant_lat: number;
  restaurant_lng: number;
  restaurant_prep_minutes: number;
  rider_name: string | null;
}

export interface ItemRow {
  order_id: string;
  name: string;
  unit_price: number;
  quantity: number;
}

const SELECT = `
  SELECT o.*, r.name AS restaurant_name, r.lat AS restaurant_lat, r.lng AS restaurant_lng,
         r.prep_minutes AS restaurant_prep_minutes, rd.name AS rider_name
    FROM orders o
    JOIN restaurants r ON r.id = o.restaurant_id
    LEFT JOIN riders rd ON rd.id = o.assigned_rider_id`;

export const ordersRepository = {
  async findById(db: D1Database, id: string): Promise<{ order: OrderRow; items: ItemRow[] } | null> {
    const [o, i] = await db.batch([
      db.prepare(`${SELECT} WHERE o.id = ?`).bind(id),
      db
        .prepare(
          'SELECT order_id, name, unit_price, quantity FROM order_items WHERE order_id = ? ORDER BY created_at, rowid',
        )
        .bind(id),
    ]);
    const order = (o!.results as OrderRow[])[0];
    if (!order) return null;
    return { order, items: i!.results as ItemRow[] };
  },

  async list(
    db: D1Database,
    where: { customerId?: string; restaurantId?: string; riderId?: string; status?: string },
    limit: number,
  ): Promise<{ order: OrderRow; items: ItemRow[] }[]> {
    const clauses: string[] = [];
    const args: unknown[] = [];
    if (where.customerId) (clauses.push('o.customer_id = ?'), args.push(where.customerId));
    if (where.restaurantId) {
      clauses.push('o.restaurant_id = ?');
      args.push(where.restaurantId);
      // Storefront orders created before payment-first that were never paid are not
      // restaurant work. (Evaluator orders have no order_checkouts row: unchanged.)
      clauses.push(
        "NOT (o.payment_status <> 'SUCCEEDED' AND o.status = 'PLACED' AND EXISTS (SELECT 1 FROM order_checkouts oc WHERE oc.order_id = o.id))",
      );
    }
    if (where.riderId) (clauses.push('o.assigned_rider_id = ?'), args.push(where.riderId));
    if (where.status) (clauses.push('o.status = ?'), args.push(where.status));
    const sql = `${SELECT} ${clauses.length ? `WHERE ${clauses.join(' AND ')}` : ''} ORDER BY o.created_at DESC LIMIT ?`;
    const rows = (
      await db
        .prepare(sql)
        .bind(...args, limit)
        .all<OrderRow>()
    ).results;
    if (rows.length === 0) return [];
    const ids = rows.map((r) => r.id);
    const items = (
      await db
        .prepare(
          `SELECT order_id, name, unit_price, quantity FROM order_items
            WHERE order_id IN (SELECT value FROM json_each(?)) ORDER BY created_at, rowid`,
        )
        .bind(JSON.stringify(ids))
        .all<ItemRow>()
    ).results;
    const byOrder = new Map<string, ItemRow[]>();
    for (const it of items) byOrder.set(it.order_id, [...(byOrder.get(it.order_id) ?? []), it]);
    return rows.map((order) => ({ order, items: byOrder.get(order.id) ?? [] }));
  },
};

/** Public order JSON: identical shape to src/modules/orders/orders.presenter.ts. */
export function presentOrder({ order: o, items }: { order: OrderRow; items: ItemRow[] }) {
  return {
    id: o.id,
    status: o.status,
    total: o.total,
    currency: o.currency,
    customer_id: o.customer_id,
    restaurant_id: o.restaurant_id,
    restaurant: { id: o.restaurant_id, name: o.restaurant_name, lat: o.restaurant_lat, lng: o.restaurant_lng },
    payment_status: o.payment_status,
    dispatch_status: o.dispatch_status,
    rider_id: o.assigned_rider_id,
    rider: o.assigned_rider_id ? { id: o.assigned_rider_id, name: o.rider_name } : null,
    batch_id: o.batch_id,
    items: items.map((i) => ({ name: i.name, unit_price: i.unit_price, quantity: i.quantity })),
    delivery: { lat: o.delivery_lat, lng: o.delivery_lng, address: o.delivery_address },
    notes: o.notes,
    cancel_reason: o.cancel_reason,
    timestamps: {
      created_at: iso(o.created_at),
      paid_at: iso(o.paid_at),
      accepted_at: iso(o.accepted_at),
      ready_at: iso(o.ready_at),
      assigned_at: iso(o.assigned_at),
      picked_up_at: iso(o.picked_up_at),
      delivered_at: iso(o.delivered_at),
      cancelled_at: iso(o.cancelled_at),
    },
    created_at: iso(o.created_at),
    updated_at: iso(o.updated_at),
  };
}

export type OrderJson = ReturnType<typeof presentOrder>;

export async function loadPresented(db: D1Database, id: string): Promise<OrderJson | null> {
  const found = await ordersRepository.findById(db, id);
  return found ? presentOrder(found) : null;
}

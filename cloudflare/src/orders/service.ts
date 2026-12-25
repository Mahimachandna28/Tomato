import type { AuthContext } from '../../../src/common/types/auth';
import type { CreateOrderInput } from '../../../src/modules/orders/orders.schemas';
import type { Config } from '../env';
import { AppError } from '../http/errors';
import { dbNow, isUniqueViolation, orderEventStmt, uuid } from '../lib/db';
import { loadPresented, ordersRepository, presentOrder, type OrderJson } from './repository';

const KEY_PATTERN = /^[\x21-\x7E]{1,255}$/;

/** Same rules and error codes as src/modules/orders/idempotency.ts. */
export function readIdempotencyKey(raw: string | undefined): string {
  if (raw === undefined || raw.trim() === '') {
    throw AppError.badRequest('Idempotency-Key header is required', 'IDEMPOTENCY_KEY_REQUIRED');
  }
  const key = raw.trim();
  if (!KEY_PATTERN.test(key)) {
    throw AppError.badRequest('Idempotency-Key must be 1-255 visible ASCII characters', 'IDEMPOTENCY_KEY_INVALID');
  }
  return key;
}

/**
 * POST /api/orders: the key is optional. Absent (or blank) means a plain create
 * with no de-duplication; a present key must be valid and gets full idempotency.
 */
export function readOptionalIdempotencyKey(raw: string | undefined): string | null {
  if (raw === undefined || raw.trim() === '') return null;
  return readIdempotencyKey(raw);
}

function canonical(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonical);
  if (value && typeof value === 'object') {
    return Object.fromEntries(
      Object.keys(value as Record<string, unknown>)
        .sort()
        .map((k) => [k, canonical((value as Record<string, unknown>)[k])]),
    );
  }
  return value;
}

export async function requestFingerprint(input: unknown): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(JSON.stringify(canonical(input))));
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

/** Pure pricing, same as priceOrder in the Node service. */
export function priceOrder(input: Pick<CreateOrderInput, 'items' | 'total'>, defaultItemPrice: number) {
  if (input.items && input.items.length > 0) {
    const items = input.items.map((i) => ({
      name: i.name,
      unitPrice: i.unit_price ?? defaultItemPrice,
      quantity: i.quantity,
    }));
    const total = items.reduce((sum, i) => sum + i.unitPrice * i.quantity, 0);
    if (input.total !== undefined && input.total !== total) {
      throw AppError.badRequest(`total (${input.total}) does not match the sum of items (${total})`, 'TOTAL_MISMATCH');
    }
    if (total <= 0) throw AppError.validation('order total must be greater than zero');
    return { total, items };
  }
  if (input.total === undefined) throw AppError.validation('provide items (with unit_price) or total');
  return { total: input.total, items: [{ name: 'Order total', unitPrice: input.total, quantity: 1 }] };
}

async function findIdempotent(db: D1Database, customerId: string, key: string, fingerprint: string) {
  const rec = await db
    .prepare('SELECT order_id, request_hash, response_code FROM idempotency_records WHERE customer_id = ? AND key = ?')
    .bind(customerId, key)
    .first<{ order_id: string; request_hash: string; response_code: number }>();
  if (!rec) return null;
  if (rec.request_hash !== fingerprint) {
    throw AppError.unprocessable(
      'Idempotency-Key was already used with a different request body',
      'IDEMPOTENCY_KEY_REUSED',
    );
  }
  return rec;
}

export async function canViewOrder(
  db: D1Database,
  ctx: AuthContext,
  o: { id: string; customer_id: string; restaurant_id: string; assigned_rider_id: string | null },
): Promise<boolean> {
  switch (ctx.role) {
    case 'admin':
      return true;
    case 'customer':
      return o.customer_id === ctx.actorId;
    case 'restaurant':
      return o.restaurant_id === ctx.actorId;
    case 'rider': {
      if (!ctx.actorId) return false;
      if (o.assigned_rider_id === ctx.actorId) return true;
      const offer = await db
        .prepare('SELECT 1 AS x FROM delivery_offers WHERE order_id = ? AND rider_id = ? LIMIT 1')
        .bind(o.id, ctx.actorId)
        .first();
      return offer !== null;
    }
    default:
      return false;
  }
}

export const ordersService = {
  /**
   * Idempotent creation. Order, items, payment, history and the idempotency
   * record are ONE D1 batch (a transaction). The UNIQUE (customer_id, key)
   * index makes a concurrent duplicate's batch fail and roll back entirely;
   * the loser then returns the winner's order. With `key` null (no
   * Idempotency-Key header) every request creates a new order.
   */
  async create(
    db: D1Database,
    conf: Config,
    ctx: AuthContext,
    input: CreateOrderInput,
    key: string | null,
    /**
     * Internal use by the storefront checkout (src/catalog/checkout.ts): server-side
     * pricing that may include a discount (total below the sum of lines) and extra
     * statements written in the same batch. POST /api/orders never passes this.
     */
    internal?: {
      priced: { total: number; items: { name: string; unitPrice: number; quantity: number }[] };
      extraStmts: (orderId: string, now: number) => D1PreparedStatement[];
    },
  ): Promise<{ order: OrderJson; replayed: boolean; statusCode: number }> {
    if (ctx.role !== 'customer' || !ctx.actorId)
      throw AppError.forbidden('Only customers can place orders', 'FORBIDDEN_ROLE');
    const customerId = ctx.actorId;
    const fingerprint = await requestFingerprint(input);

    const replay = async () => {
      if (key === null) return null;
      const hit = await findIdempotent(db, customerId, key, fingerprint);
      if (!hit) return null;
      const order = await loadPresented(db, hit.order_id);
      if (!order) throw AppError.notFound('Order not found', 'ORDER_NOT_FOUND');
      return { order, replayed: true, statusCode: hit.response_code };
    };
    const earlier = await replay();
    if (earlier) return earlier;

    const priced = internal?.priced ?? priceOrder(input, conf.defaultItemPrice);
    const [restaurant, customer] = await Promise.all([
      db
        .prepare('SELECT id, is_open, is_eval FROM restaurants WHERE id = ?')
        .bind(input.restaurant_id)
        .first<{ id: string; is_open: number; is_eval: number }>(),
      db
        .prepare('SELECT id, default_lat, default_lng, is_eval FROM customers WHERE id = ?')
        .bind(customerId)
        .first<{ id: string; default_lat: number | null; default_lng: number | null; is_eval: number }>(),
    ]);
    // Evaluator actors and real actors never mix: an evaluator customer cannot
    // order from a real restaurant and vice versa (reported as not found).
    if (!restaurant || (customer && customer.is_eval !== restaurant.is_eval))
      throw AppError.notFound('Restaurant not found', 'RESTAURANT_NOT_FOUND');
    if (!restaurant.is_open) throw AppError.conflict('Restaurant is not accepting orders', 'RESTAURANT_CLOSED');
    if (!customer) throw AppError.unauthorized('Customer profile no longer exists', 'INVALID_TOKEN');

    const delivery =
      input.delivery ??
      (customer.default_lat !== null && customer.default_lng !== null
        ? { lat: customer.default_lat, lng: customer.default_lng, address: undefined }
        : null);
    if (!delivery) throw AppError.validation('delivery location is required (delivery.lat, delivery.lng)');

    const orderId = uuid();
    const now = await dbNow(db);
    const stmts: D1PreparedStatement[] = [
      db
        .prepare(
          `INSERT INTO orders (id, customer_id, restaurant_id, total, delivery_lat, delivery_lng, delivery_address, notes, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .bind(
          orderId,
          customerId,
          restaurant.id,
          priced.total,
          delivery.lat,
          delivery.lng,
          delivery.address ?? null,
          input.notes ?? null,
          now,
          now,
        ),
      ...priced.items.map((it, idx) =>
        db
          .prepare(
            'INSERT INTO order_items (id, order_id, name, unit_price, quantity, created_at) VALUES (?, ?, ?, ?, ?, ?)',
          )
          .bind(uuid(), orderId, it.name, it.unitPrice, it.quantity, now + idx * 0),
      ),
      db
        .prepare('INSERT INTO payments (id, order_id, amount, created_at, updated_at) VALUES (?, ?, ?, ?, ?)')
        .bind(uuid(), orderId, priced.total, now, now),
      orderEventStmt(db, {
        orderId,
        type: 'order.placed',
        toStatus: 'PLACED',
        actorRole: 'customer',
        actorId: customerId,
        payload: { total: priced.total },
        at: now,
      }),
      ...(key === null
        ? []
        : [
            db
              .prepare(
                'INSERT INTO idempotency_records (id, customer_id, key, request_hash, order_id, response_code, created_at) VALUES (?, ?, ?, ?, ?, 201, ?)',
              )
              .bind(uuid(), customerId, key, fingerprint, orderId, now),
          ]),
      ...(internal ? internal.extraStmts(orderId, now) : []),
    ];
    try {
      await db.batch(stmts);
    } catch (err) {
      if (isUniqueViolation(err)) {
        const winner = await replay();
        if (winner) return winner;
      }
      throw err;
    }
    const order = await loadPresented(db, orderId);
    if (!order) throw AppError.notFound('Order not found');
    return { order, replayed: false, statusCode: 201 };
  },

  async get(db: D1Database, ctx: AuthContext, orderId: string): Promise<OrderJson> {
    const found = await ordersRepository.findById(db, orderId);
    if (!found) throw AppError.notFound('Order not found', 'ORDER_NOT_FOUND');
    if (!(await canViewOrder(db, ctx, found.order))) {
      throw AppError.forbidden('You do not have access to this order', 'FORBIDDEN_OWNERSHIP');
    }
    return presentOrder(found);
  },

  async list(db: D1Database, ctx: AuthContext, q: { status?: string; limit: number }): Promise<OrderJson[]> {
    const where: { customerId?: string; restaurantId?: string; riderId?: string; status?: string } = {
      status: q.status,
    };
    if (ctx.role === 'customer') where.customerId = ctx.actorId;
    else if (ctx.role === 'restaurant') where.restaurantId = ctx.actorId;
    else if (ctx.role === 'rider') where.riderId = ctx.actorId;
    return (await ordersRepository.list(db, where, q.limit)).map(presentOrder);
  },
};

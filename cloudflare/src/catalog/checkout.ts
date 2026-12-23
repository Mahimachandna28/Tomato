import { z } from 'zod';
import type { AuthContext } from '../../../src/common/types/auth';
import type { CreateOrderInput } from '../../../src/modules/orders/orders.schemas';
import type { Config } from '../env';
import { AppError } from '../http/errors';
import { parseJson, uuid } from '../lib/db';
import { ordersRepository } from '../orders/repository';
import { canViewOrder, ordersService } from '../orders/service';
import { priceCart, QuoteSchema, type Quote, type QuoteInput } from './pricing';
import { catalogService, haversineKm, SERVICE_RADIUS_KM } from './service';

const phone = z
  .string()
  .trim()
  .transform((s) => s.replace(/[\s-]/g, ''))
  .refine((s) => /^(\+91)?[6-9]\d{9}$/.test(s), 'enter a 10-digit Indian mobile number');

export const AddressSchema = z.object({
  label: z.string().trim().min(1).max(40).default('Home'),
  address: z.string().trim().min(5).max(300),
  lat: z.number().min(-90).max(90),
  lng: z.number().min(-180).max(180),
});

export const CheckoutSchema = QuoteSchema.extend({
  address: AddressSchema,
  contact: z.object({ name: z.string().trim().min(2).max(80), phone }),
  notes: z.string().trim().max(300).optional(),
  /** The total the customer saw; a different server total returns 409 PRICE_CHANGED. */
  expected_total: z.number().int().positive().optional(),
});
export type CheckoutInput = z.infer<typeof CheckoutSchema>;

async function loadForQuote(db: D1Database, conf: Config, restaurantId: string) {
  const [profile, menu] = await Promise.all([
    catalogService.profileFor(db, conf, restaurantId),
    catalogService.menuFor(db, restaurantId),
  ]);
  if (!profile) throw AppError.notFound('Restaurant not found', 'RESTAURANT_NOT_FOUND');
  return { profile, menu };
}

export const checkoutService = {
  async quote(db: D1Database, conf: Config, input: QuoteInput): Promise<Quote> {
    const { profile, menu } = await loadForQuote(db, conf, input.restaurant_id);
    return priceCart(input, profile, menu);
  },

  /**
   * Places a storefront order: prices the cart on the server, then creates the
   * order through the same service as POST /api/orders (idempotency, payment
   * row, order.placed event) with the price breakdown in the same D1 batch.
   */
  async placeOrder(db: D1Database, conf: Config, ctx: AuthContext, input: CheckoutInput, key: string) {
    if (ctx.role !== 'customer' || !ctx.actorId) {
      throw AppError.forbidden('Only customers can place orders', 'FORBIDDEN_ROLE');
    }
    const { profile, menu } = await loadForQuote(db, conf, input.restaurant_id);
    if (!profile.is_open)
      throw AppError.conflict(`${profile.name} is not accepting orders right now`, 'RESTAURANT_CLOSED');
    if (haversineKm(input.address, profile) > SERVICE_RADIUS_KM) {
      throw AppError.unprocessable(`${profile.name} does not deliver to this address`, 'OUT_OF_DELIVERY_AREA');
    }
    const quote = priceCart(input, profile, menu);
    if (input.coupon && quote.coupon && !quote.coupon.valid) {
      throw AppError.unprocessable(quote.coupon.message, 'COUPON_INVALID', { quote });
    }
    if (input.expected_total !== undefined && input.expected_total !== quote.total) {
      throw AppError.conflict('Prices changed since you opened checkout. Please review your order.', 'PRICE_CHANGED', {
        quote,
      });
    }
    const lines = quote.lines.map((l) => ({ name: l.label, unitPrice: l.unit_price, quantity: l.quantity }));
    const netDelivery = quote.delivery_fee - quote.delivery_discount;
    if (netDelivery > 0) lines.push({ name: 'Delivery fee', unitPrice: netDelivery, quantity: 1 });
    if (quote.tax > 0)
      lines.push({ name: `Taxes (GST ${quote.tax_rate_percent}%)`, unitPrice: quote.tax, quantity: 1 });

    const orderInput: CreateOrderInput = {
      restaurant_id: input.restaurant_id,
      items: lines.map((l) => ({ name: l.name, unit_price: l.unitPrice, quantity: l.quantity })),
      total: quote.total,
      delivery: { lat: input.address.lat, lng: input.address.lng, address: input.address.address },
      notes: input.notes,
    };
    const result = await ordersService.create(db, conf, ctx, orderInput, key, {
      priced: { total: quote.total, items: lines },
      extraStmts: (orderId, now) => [
        db
          .prepare(
            `INSERT INTO order_checkouts (order_id, subtotal, delivery_fee, tax, discount, coupon, lines, contact_name, contact_phone, address_label, created_at)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          )
          .bind(
            orderId,
            quote.subtotal,
            netDelivery,
            quote.tax,
            quote.discount + quote.delivery_discount,
            quote.coupon?.valid ? quote.coupon.code : null,
            JSON.stringify(quote.lines),
            input.contact.name,
            input.contact.phone,
            input.address.label,
            now,
          ),
      ],
    });
    return { ...result, quote };
  },

  /** Storefront details of an order for anyone who may view it (customer, its restaurant, its rider, admin). */
  async details(db: D1Database, conf: Config, ctx: AuthContext, orderId: string) {
    const found = await ordersRepository.findById(db, orderId);
    if (!found) throw AppError.notFound('Order not found', 'ORDER_NOT_FOUND');
    if (!(await canViewOrder(db, ctx, found.order))) {
      throw AppError.forbidden('You do not have access to this order', 'FORBIDDEN_OWNERSHIP');
    }
    const o = found.order;
    const [co, rest, rider, customer] = await Promise.all([
      db.prepare('SELECT * FROM order_checkouts WHERE order_id = ?').bind(orderId).first<Record<string, unknown>>(),
      catalogService.profileFor(db, conf, o.restaurant_id),
      o.assigned_rider_id
        ? db
            .prepare('SELECT id, name, last_lat, last_lng, last_seen_at FROM riders WHERE id = ?')
            .bind(o.assigned_rider_id)
            .first<{
              id: string;
              name: string;
              last_lat: number | null;
              last_lng: number | null;
              last_seen_at: number | null;
            }>()
        : null,
      db
        .prepare('SELECT u.name, c.phone FROM customers c JOIN users u ON u.id = c.user_id WHERE c.id = ?')
        .bind(o.customer_id)
        .first<{ name: string; phone: string | null }>(),
    ]);
    const restRow = rest
      ? null
      : await db
          .prepare('SELECT id, name, address, lat, lng FROM restaurants WHERE id = ?')
          .bind(o.restaurant_id)
          .first<{ id: string; name: string; address: string | null; lat: number; lng: number }>();
    return {
      order_id: orderId,
      restaurant: rest
        ? {
            id: rest.id,
            slug: rest.slug,
            name: rest.name,
            address: rest.address,
            lat: rest.lat,
            lng: rest.lng,
            image: rest.image,
          }
        : restRow
          ? { ...restRow, slug: null, image: null }
          : null,
      rider: rider ? { id: rider.id, name: rider.name, lat: rider.last_lat, lng: rider.last_lng } : null,
      delivery: { lat: o.delivery_lat, lng: o.delivery_lng, address: o.delivery_address },
      contact: co
        ? {
            name: co.contact_name as string,
            phone: co.contact_phone as string,
            label: (co.address_label as string) ?? null,
          }
        : { name: customer?.name ?? 'Customer', phone: customer?.phone ?? null, label: null },
      pricing: co
        ? {
            subtotal: co.subtotal as number,
            delivery_fee: co.delivery_fee as number,
            tax: co.tax as number,
            discount: co.discount as number,
            coupon: (co.coupon as string) ?? null,
            total: o.total,
            lines: parseJson<unknown[]>(co.lines as string, []),
          }
        : null,
    };
  },
};

// ------------------------------------------------------------ customer profile

export const ProfileSchema = z.object({ name: z.string().trim().min(2).max(80).optional(), phone: phone.optional() });

export const profileService = {
  async get(db: D1Database, ctx: AuthContext) {
    const row = await db
      .prepare(
        'SELECT u.id, u.email, u.name, u.role, c.phone FROM users u LEFT JOIN customers c ON c.user_id = u.id WHERE u.id = ?',
      )
      .bind(ctx.userId)
      .first<{ id: string; email: string; name: string; role: string; phone: string | null }>();
    if (!row) throw AppError.unauthorized('Account no longer exists', 'INVALID_TOKEN');
    return { ...row, actor_id: ctx.actorId };
  },
  async update(db: D1Database, ctx: AuthContext, input: z.infer<typeof ProfileSchema>) {
    const stmts: D1PreparedStatement[] = [];
    if (input.name)
      stmts.push(
        db.prepare('UPDATE users SET name = ?, updated_at = ? WHERE id = ?').bind(input.name, Date.now(), ctx.userId),
      );
    if (input.phone && ctx.role === 'customer' && ctx.actorId) {
      stmts.push(
        db
          .prepare('UPDATE customers SET phone = ?, updated_at = ? WHERE id = ?')
          .bind(input.phone, Date.now(), ctx.actorId),
      );
    }
    if (stmts.length) await db.batch(stmts);
    return this.get(db, ctx);
  },
};

export const addressService = {
  async list(db: D1Database, customerId: string) {
    const rows = (
      await db
        .prepare(
          'SELECT id, label, address, lat, lng, is_default FROM customer_addresses WHERE customer_id = ? ORDER BY is_default DESC, created_at DESC',
        )
        .bind(customerId)
        .all<{ id: string; label: string; address: string; lat: number; lng: number; is_default: number }>()
    ).results;
    return rows.map((r) => ({ ...r, is_default: r.is_default === 1 }));
  },
  async add(db: D1Database, customerId: string, input: z.infer<typeof AddressSchema> & { is_default?: boolean }) {
    const count = await db
      .prepare('SELECT COUNT(*) AS n FROM customer_addresses WHERE customer_id = ?')
      .bind(customerId)
      .first<{ n: number }>();
    if ((count?.n ?? 0) >= 10) throw AppError.conflict('You can save up to 10 addresses', 'ADDRESS_LIMIT');
    const id = uuid();
    const now = Date.now();
    const makeDefault = input.is_default || (count?.n ?? 0) === 0;
    await db.batch([
      ...(makeDefault
        ? [db.prepare('UPDATE customer_addresses SET is_default = 0 WHERE customer_id = ?').bind(customerId)]
        : []),
      db
        .prepare(
          'INSERT INTO customer_addresses (id, customer_id, label, address, lat, lng, is_default, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)',
        )
        .bind(id, customerId, input.label, input.address, input.lat, input.lng, makeDefault ? 1 : 0, now, now),
      ...(makeDefault
        ? [
            db
              .prepare('UPDATE customers SET default_lat = ?, default_lng = ?, updated_at = ? WHERE id = ?')
              .bind(input.lat, input.lng, now, customerId),
          ]
        : []),
    ]);
    return this.list(db, customerId);
  },
  async remove(db: D1Database, customerId: string, id: string) {
    const r = await db
      .prepare('DELETE FROM customer_addresses WHERE id = ? AND customer_id = ?')
      .bind(id, customerId)
      .run();
    if (!r.meta.changes) throw AppError.notFound('Address not found', 'ADDRESS_NOT_FOUND');
    return this.list(db, customerId);
  },
  async makeDefault(db: D1Database, customerId: string, id: string) {
    const a = await db
      .prepare('SELECT lat, lng FROM customer_addresses WHERE id = ? AND customer_id = ?')
      .bind(id, customerId)
      .first<{ lat: number; lng: number }>();
    if (!a) throw AppError.notFound('Address not found', 'ADDRESS_NOT_FOUND');
    const now = Date.now();
    await db.batch([
      db.prepare('UPDATE customer_addresses SET is_default = (id = ?) WHERE customer_id = ?').bind(id, customerId),
      db
        .prepare('UPDATE customers SET default_lat = ?, default_lng = ?, updated_at = ? WHERE id = ?')
        .bind(a.lat, a.lng, now, customerId),
    ]);
    return this.list(db, customerId);
  },
};

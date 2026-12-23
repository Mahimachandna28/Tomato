import type { AuthContext } from '../../../src/common/types/auth';
import type { Config } from '../env';
import { AppError } from '../http/errors';
import { dbNow, iso, isUniqueViolation, orderEventStmt, parseJson } from '../lib/db';
import { log } from '../lib/log';
import { loadPresented, type OrderJson } from '../orders/repository';
import { requestFingerprint } from '../orders/service';
import type { CheckoutInput } from './checkout';
import type { Quote } from './pricing';
import { catalogService } from './service';

/**
 * Payment-first storefront checkout.
 *
 * A checkout creates a pending-payment record (checkout_sessions), never an
 * order. Only confirmPaid(), called after the payment was verified on the
 * server, inserts the real order as PLACED + SUCCEEDED, in one D1 batch
 * (a transaction) whose INSERT INTO orders (primary key = session id) can
 * succeed only once. Restaurants, riders, dispatch and the order state machine
 * read `orders` only, so an unpaid checkout is invisible to all of them.
 */

export interface SessionRow {
  id: string;
  customer_id: string;
  restaurant_id: string;
  status: 'AWAITING_PAYMENT' | 'PLACED' | 'CANCELLED';
  payment_status: 'PENDING' | 'FAILED' | 'SUCCEEDED';
  total: number;
  currency: string;
  items: string;
  delivery_lat: number;
  delivery_lng: number;
  delivery_address: string | null;
  notes: string | null;
  subtotal: number;
  delivery_fee: number;
  tax: number;
  discount: number;
  coupon: string | null;
  lines: string;
  contact_name: string;
  contact_phone: string;
  address_label: string | null;
  idempotency_key: string;
  request_hash: string;
  provider_payment_id: string | null;
  refund_required: number;
  cancel_reason: string | null;
  created_at: number;
  updated_at: number;
  paid_at: number | null;
  cancelled_at: number | null;
}

interface PricedLine {
  name: string;
  unitPrice: number;
  quantity: number;
}

export const loadSession = (db: D1Database, id: string) =>
  db.prepare('SELECT * FROM checkout_sessions WHERE id = ?').bind(id).first<SessionRow>();

/** The status shown for a checkout that has not been paid yet. Never PLACED. */
export const AWAITING_PAYMENT = 'AWAITING_PAYMENT';

async function restaurantOf(db: D1Database, conf: Config, id: string) {
  const p = await catalogService.profileFor(db, conf, id);
  if (p) return { id: p.id, slug: p.slug, name: p.name, address: p.address, lat: p.lat, lng: p.lng, image: p.image };
  const r = await db
    .prepare('SELECT id, name, address, lat, lng FROM restaurants WHERE id = ?')
    .bind(id)
    .first<{ id: string; name: string; address: string | null; lat: number; lng: number }>();
  return r ? { ...r, slug: null, image: null } : null;
}

/** Same JSON shape as an order, with status AWAITING_PAYMENT (or CANCELLED) and no order workflow fields. */
async function present(db: D1Database, conf: Config, s: SessionRow) {
  const rest = await restaurantOf(db, conf, s.restaurant_id);
  const items = parseJson<{ name: string; unit_price: number; quantity: number }[]>(s.items, []);
  const order = {
    id: s.id,
    status: s.status === 'CANCELLED' ? 'CANCELLED' : AWAITING_PAYMENT,
    total: s.total,
    currency: s.currency,
    customer_id: s.customer_id,
    restaurant_id: s.restaurant_id,
    restaurant: { id: s.restaurant_id, name: rest?.name ?? 'Restaurant', lat: rest?.lat ?? 0, lng: rest?.lng ?? 0 },
    payment_status: s.payment_status,
    dispatch_status: 'NOT_STARTED',
    rider_id: null,
    rider: null,
    batch_id: null,
    items,
    delivery: { lat: s.delivery_lat, lng: s.delivery_lng, address: s.delivery_address },
    notes: s.notes,
    cancel_reason: s.cancel_reason,
    timestamps: {
      created_at: iso(s.created_at),
      paid_at: null,
      accepted_at: null,
      ready_at: null,
      assigned_at: null,
      picked_up_at: null,
      delivered_at: null,
      cancelled_at: iso(s.cancelled_at),
    },
    created_at: iso(s.created_at),
    updated_at: iso(s.updated_at),
  };
  const details = {
    order_id: s.id,
    restaurant: rest,
    rider: null,
    delivery: order.delivery,
    contact: { name: s.contact_name, phone: s.contact_phone, label: s.address_label },
    pricing: {
      subtotal: s.subtotal,
      delivery_fee: s.delivery_fee,
      tax: s.tax,
      discount: s.discount,
      coupon: s.coupon,
      total: s.total,
      lines: parseJson<unknown[]>(s.lines, []),
    },
  };
  return { order, details };
}

function ownSession(ctx: AuthContext, s: SessionRow | null, allowAdmin = false): SessionRow {
  if (!s) throw AppError.notFound('Order not found', 'ORDER_NOT_FOUND');
  const ok = (ctx.role === 'customer' && ctx.actorId === s.customer_id) || (allowAdmin && ctx.role === 'admin');
  if (!ok) throw AppError.forbidden('You do not have access to this order', 'FORBIDDEN_OWNERSHIP');
  return s;
}

export type ConfirmOutcome =
  | { kind: 'processed'; orderId: string; orderStatus: string }
  | { kind: 'duplicate'; orderId: string }
  | { kind: 'refund_required'; orderId: string; reason: 'checkout_cancelled' | 'already_paid_by_other_payment' }
  | { kind: 'amount_mismatch'; expected: number; received: number }
  | { kind: 'not_found' };

export const checkoutSessions = {
  /** Creates (idempotently) the pending-payment record for a priced cart. */
  async create(
    db: D1Database,
    conf: Config,
    ctx: AuthContext,
    input: CheckoutInput,
    key: string,
    priced: { quote: Quote; lines: PricedLine[]; netDelivery: number },
  ): Promise<{
    order: Awaited<ReturnType<typeof present>>['order'] | OrderJson;
    replayed: boolean;
    statusCode: number;
  }> {
    const customerId = ctx.actorId!;
    const fingerprint = await requestFingerprint(input);
    const replay = async () => {
      const hit = await db
        .prepare('SELECT * FROM checkout_sessions WHERE customer_id = ? AND idempotency_key = ?')
        .bind(customerId, key)
        .first<SessionRow>();
      if (!hit) return null;
      if (hit.request_hash !== fingerprint) {
        throw AppError.unprocessable(
          'Idempotency-Key was already used with a different request body',
          'IDEMPOTENCY_KEY_REUSED',
        );
      }
      // Already paid: answer with the real order.
      const placed = hit.status === 'PLACED' ? await loadPresented(db, hit.id) : null;
      return { order: placed ?? (await present(db, conf, hit)).order, replayed: true, statusCode: 201 };
    };
    const earlier = await replay();
    if (earlier) return earlier;

    const { quote, lines, netDelivery } = priced;
    const id = crypto.randomUUID();
    const now = await dbNow(db);
    try {
      await db
        .prepare(
          `INSERT INTO checkout_sessions
             (id, customer_id, restaurant_id, total, items, delivery_lat, delivery_lng, delivery_address, notes,
              subtotal, delivery_fee, tax, discount, coupon, lines, contact_name, contact_phone, address_label,
              idempotency_key, request_hash, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .bind(
          id,
          customerId,
          input.restaurant_id,
          quote.total,
          JSON.stringify(lines.map((l) => ({ name: l.name, unit_price: l.unitPrice, quantity: l.quantity }))),
          input.address.lat,
          input.address.lng,
          input.address.address,
          input.notes ?? null,
          quote.subtotal,
          netDelivery,
          quote.tax,
          quote.discount + quote.delivery_discount,
          quote.coupon?.valid ? quote.coupon.code : null,
          JSON.stringify(quote.lines),
          input.contact.name,
          input.contact.phone,
          input.address.label,
          key,
          fingerprint,
          now,
          now,
        )
        .run();
    } catch (err) {
      if (isUniqueViolation(err)) {
        const winner = await replay();
        if (winner) return winner;
      }
      throw err;
    }
    const s = (await loadSession(db, id))!;
    return { order: (await present(db, conf, s)).order, replayed: false, statusCode: 201 };
  },

  /** A customer's own checkout (or, once paid, a pointer to the order). Admins may read it too. */
  async get(db: D1Database, conf: Config, ctx: AuthContext, id: string) {
    const s = ownSession(ctx, await loadSession(db, id), true);
    const p = await present(db, conf, s);
    return {
      ...p,
      checkout: {
        id: s.id,
        status: s.status,
        payment_status: s.payment_status,
        refund_required: s.refund_required === 1,
        order_id: s.status === 'PLACED' ? s.id : null,
      },
    };
  },

  /** The customer's unpaid checkouts from the last 7 days (newest first). */
  async listAwaiting(db: D1Database, conf: Config, ctx: AuthContext) {
    if (ctx.role !== 'customer' || !ctx.actorId) return { checkouts: [] };
    const now = await dbNow(db);
    const rows = (
      await db
        .prepare(
          `SELECT * FROM checkout_sessions WHERE customer_id = ? AND status = 'AWAITING_PAYMENT' AND created_at > ?
            ORDER BY created_at DESC LIMIT 20`,
        )
        .bind(ctx.actorId, now - 7 * 24 * 3600 * 1000)
        .all<SessionRow>()
    ).results;
    return { checkouts: await Promise.all(rows.map(async (r) => (await present(db, conf, r)).order)) };
  },

  /** The customer abandons an unpaid checkout. A paid one is an order and is cancelled through the order API. */
  async cancel(db: D1Database, conf: Config, ctx: AuthContext, id: string, reason?: string) {
    const s = ownSession(ctx, await loadSession(db, id));
    if (s.status === 'PLACED') {
      throw AppError.conflict('This order is already paid and placed', 'ALREADY_PAID');
    }
    if (s.status === 'AWAITING_PAYMENT') {
      const now = await dbNow(db);
      await db.batch([
        db
          .prepare(
            `UPDATE checkout_sessions SET status = 'CANCELLED', cancel_reason = ?, cancelled_at = ?, updated_at = ?
              WHERE id = ? AND status = 'AWAITING_PAYMENT'`,
          )
          .bind(reason ?? 'Cancelled before payment', now, now, s.id),
        db
          .prepare(
            "UPDATE payment_attempts SET status = 'CANCELLED', error_reason = 'checkout_cancelled', updated_at = ? WHERE order_id = ? AND status = 'CREATED'",
          )
          .bind(now, s.id),
      ]);
    }
    return this.get(db, conf, ctx, id);
  },

  /** Records a failed payment attempt: the checkout stays payable. */
  async markFailed(db: D1Database, id: string) {
    await db
      .prepare(
        `UPDATE checkout_sessions SET payment_status = 'FAILED', updated_at = ?
          WHERE id = ? AND status = 'AWAITING_PAYMENT' AND payment_status = 'PENDING'`,
      )
      .bind(Date.now(), id)
      .run();
  },

  /**
   * Turns a verified payment into an order, exactly once.
   *
   * Call only after the payment was verified server-side. `amount` is in
   * rupees. Concurrent or repeated calls (Checkout handler, webhook, retries)
   * are safe: the order insert uses the session id as primary key and the
   * payment event id is the payment_events primary key, so the batch that
   * places the order can commit only once; every other call is a duplicate.
   */
  async confirmPaid(
    db: D1Database,
    conf: Config,
    sessionId: string,
    payment: { eventId: string; paymentId: string; amount: number; provider: string; raw: Record<string, unknown> },
  ): Promise<ConfirmOutcome> {
    const s = await loadSession(db, sessionId);
    if (!s) return { kind: 'not_found' };
    const now = await dbNow(db);
    const paymentEvent = (
      status: 'PROCESSED' | 'IGNORED' | 'REJECTED',
      reason: string | null,
      orderId: string | null,
    ) =>
      db
        .prepare(
          `INSERT OR IGNORE INTO payment_events (event_id, type, order_id, amount, status, status_reason, signature_timestamp, payload, received_at)
           VALUES (?, 'payment.succeeded', ?, ?, ?, ?, ?, ?, ?)`,
        )
        .bind(
          payment.eventId,
          orderId,
          payment.amount,
          status,
          reason,
          Math.floor(now / 1000),
          JSON.stringify({ session_id: s.id, ...payment.raw }),
          now,
        );

    if (!Number.isInteger(payment.amount) || payment.amount !== s.total) {
      log('warn', 'checkout payment amount mismatch', { session_id: s.id });
      return { kind: 'amount_mismatch', expected: s.total, received: payment.amount };
    }
    if (s.status === 'PLACED') {
      if (s.provider_payment_id === payment.paymentId) return { kind: 'duplicate', orderId: s.id };
      // A second, different payment for a checkout that is already placed.
      await db.batch([
        db.prepare('UPDATE checkout_sessions SET refund_required = 1, updated_at = ? WHERE id = ?').bind(now, s.id),
        paymentEvent('IGNORED', 'already_paid_refund_required', s.id),
      ]);
      log('warn', 'second payment for a placed checkout: refund required', { session_id: s.id });
      return { kind: 'refund_required', orderId: s.id, reason: 'already_paid_by_other_payment' };
    }
    if (s.status === 'CANCELLED') {
      // Paid after the customer cancelled: never place it; the money must be refunded.
      await db.batch([
        db
          .prepare(
            `UPDATE checkout_sessions SET payment_status = 'SUCCEEDED', provider_payment_id = COALESCE(provider_payment_id, ?),
               refund_required = 1, paid_at = COALESCE(paid_at, ?), updated_at = ? WHERE id = ?`,
          )
          .bind(payment.paymentId, now, now, s.id),
        paymentEvent('IGNORED', 'checkout_cancelled_refund_required', null),
      ]);
      log('warn', 'payment for a cancelled checkout: refund required', { session_id: s.id });
      return { kind: 'refund_required', orderId: s.id, reason: 'checkout_cancelled' };
    }

    const items = parseJson<{ name: string; unit_price: number; quantity: number }[]>(s.items, []);
    const autoAccept = conf.autoAcceptOnPayment;
    const status = autoAccept ? 'ACCEPTED' : 'PLACED';
    const stmts: D1PreparedStatement[] = [
      // Guarded: only an awaiting checkout can become placed.
      db
        .prepare(
          `UPDATE checkout_sessions SET status = 'PLACED', payment_status = 'SUCCEEDED', provider_payment_id = ?,
             paid_at = ?, updated_at = ? WHERE id = ? AND status = 'AWAITING_PAYMENT'`,
        )
        .bind(payment.paymentId, now, now, s.id),
      // The order: primary key = session id, so a second confirmation fails the whole batch.
      db
        .prepare(
          `INSERT INTO orders (id, customer_id, restaurant_id, status, total, currency, payment_status, delivery_lat,
             delivery_lng, delivery_address, notes, paid_at, accepted_at, created_at, updated_at)
           SELECT id, customer_id, restaurant_id, ?, total, currency, 'SUCCEEDED', delivery_lat, delivery_lng,
             delivery_address, notes, ?, ?, ?, ? FROM checkout_sessions WHERE id = ? AND status = 'PLACED'
               AND provider_payment_id = ?`,
        )
        .bind(status, now, autoAccept ? now : null, now, now, s.id, payment.paymentId),
      ...items.map((it) =>
        db
          .prepare(
            'INSERT INTO order_items (id, order_id, name, unit_price, quantity, created_at) VALUES (?, ?, ?, ?, ?, ?)',
          )
          .bind(crypto.randomUUID(), s.id, it.name, it.unit_price, it.quantity, now),
      ),
      db
        .prepare(
          `INSERT INTO payments (id, order_id, amount, currency, status, provider, provider_event_id, succeeded_at, created_at, updated_at)
           VALUES (?, ?, ?, ?, 'SUCCEEDED', ?, ?, ?, ?, ?)`,
        )
        .bind(
          crypto.randomUUID(),
          s.id,
          s.total,
          s.currency,
          payment.provider,
          payment.eventId,
          now,
          s.created_at,
          now,
        ),
      db
        .prepare(
          `INSERT INTO order_checkouts (order_id, subtotal, delivery_fee, tax, discount, coupon, lines, contact_name, contact_phone, address_label, created_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .bind(
          s.id,
          s.subtotal,
          s.delivery_fee,
          s.tax,
          s.discount,
          s.coupon,
          s.lines,
          s.contact_name,
          s.contact_phone,
          s.address_label,
          now,
        ),
      db
        .prepare(
          `INSERT INTO payment_events (event_id, type, order_id, amount, status, status_reason, signature_timestamp, payload, received_at)
           VALUES (?, 'payment.succeeded', ?, ?, 'PROCESSED', NULL, ?, ?, ?)`,
        )
        .bind(
          payment.eventId,
          s.id,
          payment.amount,
          Math.floor(now / 1000),
          JSON.stringify({ session_id: s.id, ...payment.raw }),
          now,
        ),
      orderEventStmt(db, {
        orderId: s.id,
        type: 'payment.succeeded',
        payload: { event_id: payment.eventId, amount: payment.amount, provider: payment.provider },
        at: now,
      }),
      orderEventStmt(db, {
        orderId: s.id,
        type: 'order.placed',
        toStatus: 'PLACED',
        actorRole: 'customer',
        actorId: s.customer_id,
        payload: { total: s.total, paid: true, checkout_created_at: iso(s.created_at) },
        at: now,
      }),
      ...(autoAccept
        ? [
            orderEventStmt(db, {
              orderId: s.id,
              type: 'order.status_changed',
              fromStatus: 'PLACED',
              toStatus: 'ACCEPTED',
              actorRole: 'admin',
              actorId: 'payment-webhook',
              payload: { reason: 'auto_accept_on_payment' },
              at: now,
            }),
          ]
        : []),
    ];
    try {
      // One transaction. If anything else placed or cancelled this checkout first, a statement fails
      // (payments.order_id is UNIQUE, payment_events.event_id is the primary key, and order_items needs
      // the order row), so the whole batch rolls back and nothing is applied twice.
      await db.batch(stmts);
    } catch (err) {
      const after = await loadSession(db, s.id);
      if (after && after.status !== 'AWAITING_PAYMENT') {
        if (after.status === 'PLACED' && after.provider_payment_id === payment.paymentId) {
          return { kind: 'duplicate', orderId: s.id };
        }
        return this.confirmPaid(db, conf, sessionId, payment); // cancelled, or placed by another payment
      }
      throw err;
    }
    return { kind: 'processed', orderId: s.id, orderStatus: status };
  },
};

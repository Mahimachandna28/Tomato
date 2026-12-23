import { z } from 'zod';
import type { AuthContext } from '../../../src/common/types/auth';
import { coordinator } from '../dispatch/coordinator';
import type { Env } from '../env';
import { AppError, unwrap } from '../http/errors';
import { isUniqueViolation, uuid } from '../lib/db';
import { log } from '../lib/log';

/**
 * Razorpay card/UPI payments for the storefront, TEST MODE ONLY.
 *
 * - Secrets: RAZORPAY_KEY_ID, RAZORPAY_KEY_SECRET, RAZORPAY_WEBHOOK_SECRET (Cloudflare secrets).
 * - Only test key ids (rzp_test_...) are accepted. Live keys (rzp_live_...) and anything
 *   else are always refused; there is no switch that enables live payments.
 * - The key secret never leaves the Worker; the browser only gets the key id.
 * - A verified payment is applied through coordinator.applyPayment, the same path
 *   as the challenge webhook (POST /api/payments/webhook), which stays unchanged.
 */
const API = 'https://api.razorpay.com/v1';
const enc = new TextEncoder();
const str = (v: unknown) => (typeof v === 'string' && v.trim() !== '' ? v.trim() : undefined);

export function razorpayConfig(env: Env) {
  const keyId = str(env.RAZORPAY_KEY_ID);
  const keySecret = str(env.RAZORPAY_KEY_SECRET);
  const webhookSecret = str(env.RAZORPAY_WEBHOOK_SECRET);
  const mode = 'test' as const;
  let reason: 'NOT_CONFIGURED' | 'LIVE_KEYS_REFUSED' | 'INVALID_KEY_ID' | null = null;
  if (!keyId || !keySecret) reason = 'NOT_CONFIGURED';
  else if (keyId.startsWith('rzp_live_')) reason = 'LIVE_KEYS_REFUSED';
  else if (!/^rzp_test_[A-Za-z0-9]{6,40}$/.test(keyId)) reason = 'INVALID_KEY_ID';
  return { enabled: reason === null, reason, mode, keyId, keySecret, webhookSecret };
}

export function publicStatus(env: Env) {
  const c = razorpayConfig(env);
  return {
    provider: 'razorpay',
    enabled: c.enabled,
    mode: c.mode,
    key_id: c.enabled ? c.keyId : null,
    reason: c.reason,
  };
}

async function hmacHex(secret: string, message: string | Uint8Array): Promise<string> {
  const key = await crypto.subtle.importKey('raw', enc.encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, [
    'sign',
  ]);
  const sig = new Uint8Array(
    await crypto.subtle.sign('HMAC', key, typeof message === 'string' ? enc.encode(message) : message),
  );
  return [...sig].map((b) => b.toString(16).padStart(2, '0')).join('');
}

function safeEqual(a: string, b: string): boolean {
  const x = enc.encode(a);
  const y = enc.encode(b);
  let d = x.length ^ y.length;
  for (let i = 0; i < Math.min(x.length, y.length); i++) d |= x[i]! ^ y[i]!;
  return d === 0;
}

/** Razorpay Checkout signature: hex HMAC-SHA256(key_secret, "<razorpay_order_id>|<razorpay_payment_id>"). */
export const checkoutSignature = (secret: string, rzpOrderId: string, paymentId: string) =>
  hmacHex(secret, `${rzpOrderId}|${paymentId}`);

/** Razorpay webhook signature: hex HMAC-SHA256(webhook_secret, raw body). */
export const webhookSignature = (secret: string, raw: Uint8Array | string) => hmacHex(secret, raw);

interface AttemptRow {
  id: string;
  order_id: string;
  mode: 'test';
  provider_order_id: string;
  provider_payment_id: string | null;
  amount: number;
  status: 'CREATED' | 'SUCCEEDED' | 'FAILED' | 'CANCELLED';
}

interface OrderCore {
  id: string;
  customer_id: string;
  status: string;
  payment_status: string;
  total: number;
}

async function ownedOrder(db: D1Database, ctx: AuthContext, orderId: string): Promise<OrderCore> {
  const o = await db
    .prepare('SELECT id, customer_id, status, payment_status, total FROM orders WHERE id = ?')
    .bind(orderId)
    .first<OrderCore>();
  if (!o) throw AppError.notFound('Order not found', 'ORDER_NOT_FOUND');
  if (ctx.role !== 'customer' || o.customer_id !== ctx.actorId) {
    throw AppError.forbidden('You do not have access to this order', 'FORBIDDEN_OWNERSHIP');
  }
  return o;
}

export const CreatePaymentSchema = z.object({ order_id: z.string().uuid() });
export const VerifyPaymentSchema = z.object({
  order_id: z.string().uuid(),
  razorpay_order_id: z.string().min(1).max(64),
  razorpay_payment_id: z.string().min(1).max(64),
  razorpay_signature: z.string().regex(/^[0-9a-f]{64}$/i, 'razorpay_signature must be a hex HMAC-SHA256'),
});
export const PaymentFailureSchema = z.object({
  order_id: z.string().uuid(),
  razorpay_order_id: z.string().min(1).max(64),
  reason: z.enum(['failed', 'cancelled']),
  code: z.string().max(80).optional(),
  description: z.string().max(300).optional(),
});

function requireEnabled(env: Env) {
  const c = razorpayConfig(env);
  if (!c.enabled) {
    throw new AppError(
      503,
      c.reason === 'LIVE_KEYS_REFUSED' ? 'LIVE_KEYS_REFUSED' : 'PAYMENTS_NOT_CONFIGURED',
      c.reason === 'LIVE_KEYS_REFUSED'
        ? 'Live Razorpay keys are refused: this server accepts Razorpay test keys only'
        : 'Card payments are not configured on this server',
    );
  }
  return c as typeof c & { keyId: string; keySecret: string };
}

/** Applies a verified Razorpay payment exactly like a signed payment.succeeded webhook. */
async function applyCaptured(env: Env, db: D1Database, attempt: AttemptRow, paymentId: string) {
  const outcome = unwrap(
    await coordinator(env).applyPayment(
      {
        id: `rzp_${paymentId}`,
        type: 'payment.succeeded',
        data: {
          order_id: attempt.order_id,
          amount: attempt.amount,
          provider: 'razorpay',
          razorpay_order_id: attempt.provider_order_id,
          razorpay_payment_id: paymentId,
        },
      },
      Math.floor(Date.now() / 1000),
    ),
  );
  await db
    .prepare(
      `UPDATE payment_attempts SET status = 'SUCCEEDED', provider_payment_id = ?, error_code = NULL, error_reason = NULL, updated_at = ?
        WHERE id = ? AND status <> 'SUCCEEDED'`,
    )
    .bind(paymentId, Date.now(), attempt.id)
    .run();
  // A second, different payment for an order that was already paid: flag it for a refund.
  let refundRequired = false;
  if (outcome.kind === 'ignored' && outcome.reason === 'already_paid') {
    const pay = await db
      .prepare('SELECT provider_event_id FROM payments WHERE order_id = ?')
      .bind(attempt.order_id)
      .first<{ provider_event_id: string | null }>();
    refundRequired = pay?.provider_event_id !== `rzp_${paymentId}`;
    if (refundRequired) log('warn', 'razorpay duplicate payment for a paid order', { order_id: attempt.order_id });
  }
  if (outcome.kind === 'amount_mismatch') {
    throw AppError.unprocessable('Payment amount does not match the order total', 'AMOUNT_MISMATCH');
  }
  return { outcome: outcome.kind, refund_required: refundRequired };
}

export const razorpayService = {
  /** Creates (or reuses) the Razorpay order for a TOMATO order and returns what Checkout needs. */
  async createOrder(env: Env, db: D1Database, ctx: AuthContext, orderId: string) {
    const c = requireEnabled(env);
    const o = await ownedOrder(db, ctx, orderId);
    if (o.payment_status === 'SUCCEEDED') throw AppError.conflict('This order is already paid', 'ALREADY_PAID');
    if (o.status === 'CANCELLED') throw AppError.conflict('This order was cancelled', 'ORDER_CANCELLED');
    const existing = await db
      .prepare("SELECT * FROM payment_attempts WHERE order_id = ? AND status = 'CREATED'")
      .bind(o.id)
      .first<AttemptRow>();
    const user = await db
      .prepare(
        `SELECT u.name, u.email, COALESCE(oc.contact_phone, c.phone) AS phone FROM customers c JOIN users u ON u.id = c.user_id
           LEFT JOIN order_checkouts oc ON oc.order_id = ? WHERE c.id = ?`,
      )
      .bind(o.id, o.customer_id)
      .first<{ name: string; email: string; phone: string | null }>();
    const answer = (a: AttemptRow) => ({
      provider: 'razorpay',
      mode: a.mode,
      key_id: c.keyId,
      order_id: o.id,
      razorpay_order_id: a.provider_order_id,
      amount: a.amount * 100,
      currency: 'INR',
      prefill: { name: user?.name ?? '', email: user?.email ?? '', contact: user?.phone ?? '' },
    });
    if (existing && existing.amount === o.total && existing.mode === c.mode) return answer(existing);

    const res = await fetch(`${API}/orders`, {
      method: 'POST',
      headers: { Authorization: `Basic ${btoa(`${c.keyId}:${c.keySecret}`)}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ amount: o.total * 100, currency: 'INR', receipt: o.id, notes: { tomato_order_id: o.id } }),
    });
    if (!res.ok) {
      log('error', 'razorpay order creation failed', { status: res.status, order_id: o.id });
      throw new AppError(502, 'PAYMENT_PROVIDER_ERROR', 'Could not start the payment. Please try again.');
    }
    const rzp = (await res.json()) as { id?: string; amount?: number };
    if (!rzp.id || rzp.amount !== o.total * 100) {
      throw new AppError(502, 'PAYMENT_PROVIDER_ERROR', 'Unexpected response from the payment provider');
    }
    const now = Date.now();
    const attempt: AttemptRow = {
      id: uuid(),
      order_id: o.id,
      mode: c.mode,
      provider_order_id: rzp.id,
      provider_payment_id: null,
      amount: o.total,
      status: 'CREATED',
    };
    try {
      await db.batch([
        ...(existing
          ? [
              db
                .prepare(
                  "UPDATE payment_attempts SET status = 'CANCELLED', error_reason = 'superseded', updated_at = ? WHERE id = ?",
                )
                .bind(now, existing.id),
            ]
          : []),
        db
          .prepare(
            'INSERT INTO payment_attempts (id, order_id, mode, provider_order_id, amount, status, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
          )
          .bind(attempt.id, o.id, attempt.mode, attempt.provider_order_id, attempt.amount, 'CREATED', now, now),
      ]);
    } catch (err) {
      if (!isUniqueViolation(err)) throw err;
      // A concurrent click created the open attempt first: use that one.
      const winner = await db
        .prepare("SELECT * FROM payment_attempts WHERE order_id = ? AND status = 'CREATED'")
        .bind(o.id)
        .first<AttemptRow>();
      if (winner) return answer(winner);
      throw err;
    }
    return answer(attempt);
  },

  /** Verifies the Checkout handler's signature, then applies the payment (idempotent). */
  async verify(env: Env, db: D1Database, ctx: AuthContext, input: z.infer<typeof VerifyPaymentSchema>) {
    const c = requireEnabled(env);
    await ownedOrder(db, ctx, input.order_id);
    const attempt = await db
      .prepare('SELECT * FROM payment_attempts WHERE provider_order_id = ? AND order_id = ?')
      .bind(input.razorpay_order_id, input.order_id)
      .first<AttemptRow>();
    if (!attempt) throw AppError.notFound('Payment not found for this order', 'PAYMENT_NOT_FOUND');
    const expected = await checkoutSignature(c.keySecret, attempt.provider_order_id, input.razorpay_payment_id);
    if (!safeEqual(expected, input.razorpay_signature.toLowerCase())) {
      log('warn', 'razorpay signature rejected', { order_id: input.order_id });
      throw AppError.badRequest('Payment signature verification failed', 'INVALID_PAYMENT_SIGNATURE');
    }
    const applied = await applyCaptured(env, db, attempt, input.razorpay_payment_id);
    const order = await db
      .prepare('SELECT status, payment_status FROM orders WHERE id = ?')
      .bind(input.order_id)
      .first<{ status: string; payment_status: string }>();
    return {
      verified: true,
      order_id: input.order_id,
      payment_status: order?.payment_status,
      order_status: order?.status,
      ...applied,
    };
  },

  /** Records a failed or cancelled Checkout (the order stays unpaid and can be paid again). */
  async failure(env: Env, db: D1Database, ctx: AuthContext, input: z.infer<typeof PaymentFailureSchema>) {
    await ownedOrder(db, ctx, input.order_id);
    const r = await db
      .prepare(
        `UPDATE payment_attempts SET status = ?, error_code = ?, error_reason = ?, updated_at = ?
          WHERE provider_order_id = ? AND order_id = ? AND status = 'CREATED'`,
      )
      .bind(
        input.reason === 'cancelled' ? 'CANCELLED' : 'FAILED',
        input.code ?? null,
        input.description ?? input.reason,
        Date.now(),
        input.razorpay_order_id,
        input.order_id,
      )
      .run();
    const order = await db
      .prepare('SELECT payment_status FROM orders WHERE id = ?')
      .bind(input.order_id)
      .first<{ payment_status: string }>();
    return {
      recorded: (r.meta.changes ?? 0) > 0,
      order_id: input.order_id,
      payment_status: order?.payment_status,
      retry_allowed: order?.payment_status !== 'SUCCEEDED',
    };
  },

  /** Razorpay server webhook (payment.captured, order.paid, payment.failed). */
  async webhook(env: Env, db: D1Database, raw: Uint8Array, signature: string | undefined) {
    const c = razorpayConfig(env);
    if (!c.webhookSecret)
      throw new AppError(503, 'PAYMENTS_NOT_CONFIGURED', 'Razorpay webhook secret is not configured');
    if (!signature) throw AppError.unauthorized('X-Razorpay-Signature header is required', 'SIGNATURE_MISSING');
    if (!safeEqual(await webhookSignature(c.webhookSecret, raw), signature.trim().toLowerCase())) {
      log('warn', 'razorpay webhook rejected', { reason: 'INVALID_SIGNATURE' });
      throw AppError.unauthorized('Signature verification failed', 'INVALID_SIGNATURE');
    }
    let body: {
      event?: string;
      payload?: {
        payment?: {
          entity?: { id?: string; order_id?: string; amount?: number; error_code?: string; error_description?: string };
        };
      };
    };
    try {
      body = JSON.parse(new TextDecoder().decode(raw));
    } catch {
      throw AppError.badRequest('Webhook body must be valid JSON', 'INVALID_JSON');
    }
    const p = body.payload?.payment?.entity;
    if (!p?.id || !p.order_id) return { received: true, status: 'ignored', reason: 'no_payment_entity' };
    const attempt = await db
      .prepare('SELECT * FROM payment_attempts WHERE provider_order_id = ?')
      .bind(p.order_id)
      .first<AttemptRow>();
    if (!attempt) return { received: true, status: 'ignored', reason: 'unknown_order' };
    if (body.event === 'payment.captured' || body.event === 'order.paid') {
      if (p.amount !== attempt.amount * 100) {
        throw AppError.unprocessable('Payment amount does not match the order total', 'AMOUNT_MISMATCH');
      }
      const applied = await applyCaptured(env, db, attempt, p.id);
      return { received: true, status: 'processed', order_id: attempt.order_id, ...applied };
    }
    if (body.event === 'payment.failed') {
      await db
        .prepare(
          `UPDATE payment_attempts SET status = 'FAILED', error_code = ?, error_reason = ?, updated_at = ? WHERE id = ? AND status = 'CREATED'`,
        )
        .bind(p.error_code ?? null, p.error_description ?? 'failed', Date.now(), attempt.id)
        .run();
      return { received: true, status: 'processed', order_id: attempt.order_id, payment: 'failed' };
    }
    return { received: true, status: 'ignored', reason: 'unsupported_event' };
  },
};

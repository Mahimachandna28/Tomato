import { randomPointNear } from '../../../src/common/utils/geo';
import type { AuthContext } from '../../../src/common/types/auth';
import type { CreateActorsInput } from '../../../src/modules/eval/eval.schemas';
import { WebhookEventSchema } from '../../../src/modules/payments/payments.schemas';
import { NO_PASSWORD } from '../auth/password';
import { signAccessToken } from '../auth/jwt';
import { coordinator } from '../dispatch/coordinator';
import type { Config, Env } from '../env';
import { AppError, unwrap } from '../http/errors';
import { dbNow, uuid } from '../lib/db';
import { buildSignatureHeader, verifySignature } from '../payments/signature';

const SPREAD_KM = { riders: 1.5, restaurants: 1, customers: 3 } as const;
const CHUNK = 90;

/**
 * Atomically reserves `n` actors from today's (UTC) evaluator budget. The
 * upsert only applies while the new total stays within the limit, so
 * concurrent calls can never overshoot it.
 */
export async function reserveDailyActors(db: D1Database, conf: Config, n: number) {
  const day = new Date().toISOString().slice(0, 10);
  const limit = conf.evalDailyActorLimit;
  const res = await db
    .prepare(
      `INSERT INTO eval_usage (day, actors) SELECT ?1, ?2 WHERE ?2 <= ?3
       ON CONFLICT (day) DO UPDATE SET actors = actors + excluded.actors WHERE actors + excluded.actors <= ?3`,
    )
    .bind(day, n, limit)
    .run();
  if (res.meta.changes !== 1) {
    const used =
      (await db.prepare('SELECT actors FROM eval_usage WHERE day = ?').bind(day).first<{ actors: number }>())?.actors ??
      0;
    throw new AppError(429, 'EVAL_DAILY_LIMIT', 'Daily evaluator actor limit reached; try again tomorrow (UTC)', {
      limit,
      used,
      requested: n,
    });
  }
}

/**
 * POST /api/eval/actors: real users + role rows in D1 and JWTs the normal
 * auth middleware accepts. Riders are created ONLINE at their position, so
 * dispatch can find them at once. Actors are token-only (no password login).
 */
export async function createEvalActors(db: D1Database, conf: Config, jwtSecret: string, input: CreateActorsInput) {
  await reserveDailyActors(db, conf, input.riders + input.restaurants + input.customers);
  const batch = uuid().slice(0, 8);
  const now = await dbNow(db);
  const make = (n: number, spread: number) =>
    Array.from({ length: n }, (_, i) => ({
      userId: uuid(),
      actorId: uuid(),
      n: i + 1,
      ...randomPointNear(input.near, spread),
    }));
  const riders = make(input.riders, SPREAD_KM.riders);
  const restaurants = make(input.restaurants, SPREAD_KM.restaurants);
  const customers = make(input.customers, SPREAD_KM.customers);
  const email = (role: string, n: number) => `eval-${batch}-${role}-${n}@eval.tomato.local`;
  const user = (id: string, role: string, n: number, name: string) =>
    db
      .prepare(
        'INSERT INTO users (id, email, password_hash, role, name, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
      )
      .bind(id, email(role, n), NO_PASSWORD, role, name, now, now);

  const stmts: D1PreparedStatement[] = [];
  for (const r of riders) {
    stmts.push(
      user(r.userId, 'rider', r.n, `Eval Rider ${r.n}`),
      db
        .prepare(
          `INSERT INTO riders (id, user_id, name, capacity, active_count, status, last_seen_at, last_lat, last_lng, created_at, updated_at, is_eval)
           VALUES (?, ?, ?, ?, 0, 'ONLINE', ?, ?, ?, ?, ?, 1)`,
        )
        .bind(r.actorId, r.userId, `Eval Rider ${r.n}`, input.rider_capacity, now, r.lat, r.lng, now, now),
    );
  }
  for (const r of restaurants) {
    stmts.push(
      user(r.userId, 'restaurant', r.n, `Eval Restaurant ${r.n}`),
      db
        .prepare(
          'INSERT INTO restaurants (id, user_id, name, lat, lng, prep_minutes, created_at, updated_at, is_eval) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 1)',
        )
        .bind(r.actorId, r.userId, `Eval Restaurant ${r.n}`, r.lat, r.lng, conf.defaultPrepMinutes, now, now),
    );
  }
  for (const c of customers) {
    stmts.push(
      user(c.userId, 'customer', c.n, `Eval Customer ${c.n}`),
      db
        .prepare(
          'INSERT INTO customers (id, user_id, default_lat, default_lng, created_at, updated_at, is_eval) VALUES (?, ?, ?, ?, ?, ?, 1)',
        )
        .bind(c.actorId, c.userId, c.lat, c.lng, now, now),
    );
  }
  // Pairs (user + profile) always land in the same chunk.
  for (let i = 0; i < stmts.length; i += CHUNK) await db.batch(stmts.slice(i, i + CHUNK));

  const opts = { secret: jwtSecret, issuer: conf.jwtIssuer, expiresInSeconds: conf.evalTokenTtlSeconds };
  const token = async (userId: string, role: 'rider' | 'restaurant' | 'customer', actorId: string) =>
    (await signAccessToken({ userId, role, actorId }, opts)).token;
  return {
    riders: await Promise.all(
      riders.map(async (r) => ({
        id: r.actorId,
        token: await token(r.userId, 'rider', r.actorId),
        capacity: input.rider_capacity,
      })),
    ),
    restaurants: await Promise.all(
      restaurants.map(async (r) => ({ id: r.actorId, token: await token(r.userId, 'restaurant', r.actorId) })),
    ),
    customers: await Promise.all(
      customers.map(async (c) => ({ id: c.actorId, token: await token(c.userId, 'customer', c.actorId) })),
    ),
  };
}

/**
 * Demo payment provider for the web app (EVAL_MODE only): signs a real
 * payment.succeeded event with the webhook secret, verifies it with the same
 * code as the public webhook, and applies it through the coordinator.
 */
export async function simulatePaymentSucceeded(
  env: Env,
  conf: Config,
  webhookSecret: string,
  ctx: AuthContext,
  orderId: string,
) {
  const order = await env.DB.prepare(
    `SELECT o.id, o.customer_id, o.total, c.is_eval
       FROM orders o JOIN customers c ON c.id = o.customer_id WHERE o.id = ?`,
  )
    .bind(orderId)
    .first<{ id: string; customer_id: string; total: number; is_eval: number }>();
  if (!order) throw AppError.notFound('Order not found', 'ORDER_NOT_FOUND');
  if (ctx.role !== 'admin' && !(ctx.role === 'customer' && ctx.actorId === order.customer_id)) {
    throw AppError.forbidden('You can only pay for your own orders', 'FORBIDDEN_OWNERSHIP');
  }
  // Simulated payments are for evaluator-created customers (and admins) only.
  // Real storefront customers pay through Razorpay (test mode).
  if (ctx.role !== 'admin' && order.is_eval !== 1) {
    throw AppError.forbidden(
      'Simulated payments are only available for evaluator test orders; please pay with Razorpay',
      'DEMO_PAYMENT_NOT_ALLOWED',
    );
  }
  const event = {
    id: `evt_demo_${uuid()}`,
    type: 'payment.succeeded',
    data: { order_id: order.id, amount: order.total },
  };
  const raw = JSON.stringify(event);
  const header = await buildSignatureHeader(webhookSecret, raw);
  const verified = await verifySignature({
    header,
    rawBody: new TextEncoder().encode(raw),
    secret: webhookSecret,
    toleranceSeconds: conf.webhookToleranceSeconds,
  });
  if (!verified.ok) throw AppError.unavailable('Demo payment could not be signed', 'PAYMENT_NOT_APPLIED');
  const outcome = unwrap(await coordinator(env).applyPayment(WebhookEventSchema.parse(event), verified.timestamp));
  if (outcome.kind === 'processed') {
    return {
      received: true,
      event_id: event.id,
      status: 'processed',
      order_id: outcome.orderId,
      payment_status: outcome.paymentStatus,
      order_status: outcome.orderStatus,
    };
  }
  if (outcome.kind === 'ignored')
    return { received: true, event_id: event.id, status: 'ignored', reason: outcome.reason, order_id: outcome.orderId };
  throw AppError.conflict('Payment was not applied', 'PAYMENT_NOT_APPLIED', { outcome: outcome.kind });
}

/**
 * State-changing operations on orders, offers, assignments and rider capacity.
 *
 * Every function here runs INSIDE the DispatchCoordinator Durable Object,
 * under its exclusive lock (see coordinator.ts), so reads and writes never
 * interleave with another mutation. Each mutation is ONE D1 batch, which D1
 * runs as a single transaction. Defence in depth inside each batch:
 *   - compare-and-set WHERE clauses (status = expected, status = 'PENDING', ...)
 *     so later statements only apply when the earlier ones did;
 *   - CHECK (active_count BETWEEN 0 AND capacity) on riders;
 *   - partial UNIQUE indexes: one PENDING and one ACCEPTED offer per order,
 *     one ACTIVE assignment per order.
 * A constraint violation aborts and rolls back the whole batch.
 */
import type { AuthContext } from '../../../src/common/types/auth';
import { boundingBox, haversineKm } from '../../../src/common/utils/geo';
import { checkTransition } from '../../../src/modules/orders/order-state-machine';
import type { UpdateStatusInput } from '../../../src/modules/orders/orders.schemas';
import type { WebhookEvent } from '../../../src/modules/payments/payments.schemas';
import {
  computeSurge,
  hasFreeSlot,
  rankCandidates,
  type Candidate,
  type CarriedOrder,
} from '../../../src/modules/dispatch/scoring';
import type { Config, DispatchJob } from '../env';
import { AppError } from '../http/errors';
import { changes, dbNow, isUniqueViolation, json, NOW_MS, orderEventStmt, uuid } from '../lib/db';
import { loadPresented, type OrderJson } from '../orders/repository';

export interface OpsCtx {
  db: D1Database;
  conf: Config;
  /** Sends a dispatch job to the queue (after the batch committed). */
  enqueue(job: Omit<DispatchJob, 'job_id' | 'attempt'> & { attempt?: number }, delaySeconds?: number): Promise<void>;
  /** Told about every new PENDING offer, so the expiry alarm can be set without another D1 query. */
  offerCreated?(expiresAt: number): void;
}

const REOFFER_COOLDOWN_MS = 120_000;
const MAX_CANDIDATES = 200;

/** Inserts an order event only when `exists` (SQL) is true; for statements that follow a CAS update. */
function eventIf(
  db: D1Database,
  e: {
    orderId: string;
    type: string;
    payload?: Record<string, unknown>;
    actorRole?: string | null;
    actorId?: string | null;
    at: number;
  },
  existsSql: string,
  args: unknown[],
): D1PreparedStatement {
  return db
    .prepare(
      `INSERT INTO order_events (order_id, type, from_status, to_status, actor_role, actor_id, payload, created_at)
       SELECT ?, ?, NULL, NULL, ?, ?, ?, ? WHERE EXISTS (${existsSql})`,
    )
    .bind(e.orderId, e.type, e.actorRole ?? null, e.actorId ?? null, json(e.payload ?? {}), e.at, ...args);
}

// ------------------------------------------------------------------ status

interface OrderCore {
  id: string;
  status: string;
  customer_id: string;
  restaurant_id: string;
  assigned_rider_id: string | null;
  payment_status: string;
  total: number;
  dispatch_status: string;
}

async function loadCore(db: D1Database, orderId: string): Promise<OrderCore | null> {
  return db
    .prepare(
      'SELECT id, status, customer_id, restaurant_id, assigned_rider_id, payment_status, total, dispatch_status FROM orders WHERE id = ?',
    )
    .bind(orderId)
    .first<OrderCore>();
}

function assertCanWrite(ctx: AuthContext, row: OrderCore): void {
  if (ctx.role === 'admin') return;
  const owns =
    (ctx.role === 'customer' && row.customer_id === ctx.actorId) ||
    (ctx.role === 'restaurant' && row.restaurant_id === ctx.actorId) ||
    (ctx.role === 'rider' && row.assigned_rider_id !== null && row.assigned_rider_id === ctx.actorId);
  if (!owns) throw AppError.forbidden('You are not allowed to update this order', 'FORBIDDEN_OWNERSHIP');
}

/** Releases the order's ACTIVE assignment (and the rider's capacity slot) once the order is `toStatus`. */
function releaseStmts(
  db: D1Database,
  orderId: string,
  riderId: string,
  toStatus: string,
  asg: 'COMPLETED' | 'CANCELLED',
  now: number,
) {
  return [
    db
      .prepare(
        `UPDATE riders SET active_count = active_count - 1, updated_at = ?
          WHERE id = ? AND active_count > 0
            AND EXISTS (SELECT 1 FROM rider_assignments WHERE order_id = ? AND rider_id = ? AND status = 'ACTIVE')
            AND (SELECT status FROM orders WHERE id = ?) = ?`,
      )
      .bind(now, riderId, orderId, riderId, orderId, toStatus),
    db
      .prepare(
        `UPDATE rider_assignments SET status = ?, released_at = ?, updated_at = ?
          WHERE order_id = ? AND status = 'ACTIVE' AND (SELECT status FROM orders WHERE id = ?) = ?`,
      )
      .bind(asg, now, now, orderId, orderId, toStatus),
  ];
}

export async function transition(
  ops: OpsCtx,
  ctx: AuthContext,
  orderId: string,
  input: UpdateStatusInput,
): Promise<{ order: OrderJson; changed: boolean }> {
  const { db } = ops;
  const to = input.status;
  const row = await loadCore(db, orderId);
  if (!row) throw AppError.notFound('Order not found', 'ORDER_NOT_FOUND');
  assertCanWrite(ctx, row);
  const from = row.status;

  if (from !== to) {
    const check = checkTransition(ctx.role, from as never, to);
    if (!check.ok) {
      if (check.reason === 'ROLE_NOT_ALLOWED') {
        throw AppError.forbidden(`Role ${ctx.role} cannot move an order to ${to}`, 'FORBIDDEN_ROLE');
      }
      if (check.reason === 'CANCELLATION_NOT_ALLOWED') {
        throw AppError.conflict(
          `Role ${ctx.role} cannot cancel an order in status ${from}`,
          'CANCELLATION_NOT_ALLOWED',
          { from, to },
        );
      }
      throw AppError.conflict(`Illegal status transition ${from} -> ${to}`, 'INVALID_STATUS_TRANSITION', { from, to });
    }

    const now = await dbNow(db);
    const sets: string[] = ['status = ?', 'updated_at = ?'];
    const args: unknown[] = [to, now];
    const extra: D1PreparedStatement[] = [];
    let released: string | null = null;
    let readyForDispatch = false;

    const active = await db
      .prepare("SELECT id, rider_id FROM rider_assignments WHERE order_id = ? AND status = 'ACTIVE'")
      .bind(orderId)
      .first<{ id: string; rider_id: string }>();

    switch (to) {
      case 'ACCEPTED':
        if (row.payment_status !== 'SUCCEEDED') {
          throw AppError.conflict('Payment must succeed before the order can be accepted', 'PAYMENT_REQUIRED', {
            payment_status: row.payment_status,
          });
        }
        sets.push('accepted_at = ?');
        args.push(now);
        break;
      case 'READY':
        sets.push('ready_at = ?', "dispatch_status = 'SEARCHING'");
        args.push(now);
        readyForDispatch = true;
        break;
      case 'PICKED_UP':
        if (!active || !row.assigned_rider_id) {
          throw AppError.conflict('No rider has been assigned to this order yet', 'RIDER_NOT_ASSIGNED');
        }
        sets.push('picked_up_at = ?');
        args.push(now);
        break;
      case 'DELIVERED':
        sets.push('delivered_at = ?', "dispatch_status = 'CLOSED'");
        args.push(now);
        if (active) {
          extra.push(...releaseStmts(db, orderId, active.rider_id, 'DELIVERED', 'COMPLETED', now));
          released = active.rider_id;
        }
        break;
      case 'CANCELLED':
        sets.push('cancelled_at = ?', 'cancel_reason = ?', 'cancelled_by = ?', "dispatch_status = 'CLOSED'");
        args.push(now, input.reason ?? null, ctx.role);
        extra.push(
          db
            .prepare(
              `UPDATE delivery_offers SET status = 'CANCELLED', responded_at = ?, response_reason = 'order_cancelled', updated_at = ?
                WHERE order_id = ? AND status = 'PENDING' AND (SELECT status FROM orders WHERE id = ?) = 'CANCELLED'`,
            )
            .bind(now, now, orderId, orderId),
        );
        if (active) {
          extra.push(...releaseStmts(db, orderId, active.rider_id, 'CANCELLED', 'CANCELLED', now));
          released = active.rider_id;
        }
        break;
      default:
        throw AppError.conflict(`Illegal status transition ${from} -> ${to}`, 'INVALID_STATUS_TRANSITION');
    }

    const results = await db.batch([
      // Compare-and-set on the current status.
      db.prepare(`UPDATE orders SET ${sets.join(', ')} WHERE id = ? AND status = ?`).bind(...args, orderId, from),
      ...extra,
      db
        .prepare(
          `INSERT INTO order_events (order_id, type, from_status, to_status, actor_role, actor_id, payload, created_at)
           SELECT ?, 'order.status_changed', ?, ?, ?, ?, ?, ? WHERE (SELECT status FROM orders WHERE id = ?) = ?`,
        )
        .bind(
          orderId,
          from,
          to,
          ctx.role,
          ctx.actorId ?? ctx.userId,
          json({
            ...(input.reason ? { reason: input.reason } : {}),
            ...(released ? { released_rider_id: released } : {}),
          }),
          now,
          orderId,
          to,
        ),
    ]);
    if (changes(results[0]!) !== 1) {
      throw AppError.conflict('The order changed while it was being updated; retry', 'CONCURRENT_UPDATE');
    }
    if (readyForDispatch) await ops.enqueue({ order_id: orderId, trigger: 'order_ready' });
    const order = await loadPresented(db, orderId);
    if (!order) throw AppError.notFound('Order not found', 'ORDER_NOT_FOUND');
    return { order, changed: true };
  }

  const order = await loadPresented(db, orderId);
  if (!order) throw AppError.notFound('Order not found', 'ORDER_NOT_FOUND');
  return { order, changed: false }; // idempotent repeat of the current state
}

// ---------------------------------------------------------------- dispatch

export type DispatchResult =
  | { kind: 'offered'; offerId: string; riderId: string; expiresAt: number; distanceKm: number }
  | { kind: 'order_missing' }
  | { kind: 'not_ready'; status: string }
  | { kind: 'already_assigned' }
  | { kind: 'offer_pending'; offerId: string }
  | { kind: 'no_candidates' }
  | { kind: 'eval_expired' };

/**
 * Evaluator orders left READY for longer than EVAL_DISPATCH_EXPIRY_HOURS (abandoned test runs)
 * stop being re-dispatched automatically: every retry scans riders and spends the shared D1 read
 * quota. The order itself is not changed; a rider holding a live offer can still accept it, and
 * the evaluator can still cancel it. Real orders are never affected.
 */
export function evalExpiryMs(conf: { evalDispatchExpiryHours: number }): number | null {
  return conf.evalDispatchExpiryHours > 0 ? conf.evalDispatchExpiryHours * 3_600_000 : null;
}

/** Expires PENDING offers whose deadline passed by the D1 clock. Returns the affected order ids. */
export async function expireOverdue(ops: OpsCtx, orderId?: string): Promise<string[]> {
  const { db } = ops;
  const rows = (
    await db
      .prepare(
        `SELECT id, order_id FROM delivery_offers
          WHERE status = 'PENDING' AND expires_at <= ${NOW_MS} ${orderId ? 'AND order_id = ?' : ''}
          ORDER BY expires_at LIMIT 100`,
      )
      .bind(...(orderId ? [orderId] : []))
      .all<{ id: string; order_id: string }>()
  ).results;
  const touched = new Set<string>();
  for (const r of rows) {
    const now = await dbNow(db);
    const res = await db.batch([
      db
        .prepare(
          `UPDATE delivery_offers SET status = 'EXPIRED', responded_at = ?, response_reason = 'expired', updated_at = ?
            WHERE id = ? AND status = 'PENDING' AND expires_at <= ?`,
        )
        .bind(now, now, r.id, now),
      db
        .prepare(
          `UPDATE orders SET dispatch_status = 'SEARCHING', updated_at = ?
            WHERE id = ? AND status = 'READY' AND assigned_rider_id IS NULL
              AND EXISTS (SELECT 1 FROM delivery_offers WHERE id = ? AND status = 'EXPIRED' AND responded_at = ?)`,
        )
        .bind(now, r.order_id, r.id, now),
      eventIf(
        db,
        {
          orderId: r.order_id,
          type: 'dispatch.offer_expired',
          payload: { offer_id: r.id, reason: 'expired' },
          at: now,
        },
        "SELECT 1 FROM delivery_offers WHERE id = ? AND status = 'EXPIRED' AND responded_at = ?",
        [r.id, now],
      ),
    ]);
    if (changes(res[0]!) === 1) touched.add(r.order_id);
  }
  return [...touched];
}

interface RiderCandRow {
  id: string;
  capacity: number;
  active_count: number;
  last_lat: number;
  last_lng: number;
  pending: number;
}

export function searchRadii(base: number, max: number): number[] {
  const radii = [base, base * 2, max].filter((r) => r <= max);
  return [...new Set(radii)].sort((a, b) => a - b);
}

/**
 * One dispatch run: nearest eligible online rider gets a 30 s offer.
 * Idempotent: a duplicate job finds the live offer (or the assignment) and does nothing.
 */
export async function dispatchOrder(ops: OpsCtx, orderId: string): Promise<DispatchResult> {
  const { db, conf } = ops;
  const order = await db
    .prepare(
      `SELECT o.status, o.assigned_rider_id, o.dispatch_attempts, o.dispatch_status, o.delivery_lat, o.delivery_lng,
              o.ready_at, r.lat AS pickup_lat, r.lng AS pickup_lng, r.is_eval
         FROM orders o JOIN restaurants r ON r.id = o.restaurant_id WHERE o.id = ?`,
    )
    .bind(orderId)
    .first<{
      status: string;
      assigned_rider_id: string | null;
      dispatch_attempts: number;
      dispatch_status: string;
      delivery_lat: number;
      delivery_lng: number;
      pickup_lat: number;
      pickup_lng: number;
      is_eval: number;
      ready_at: number | null;
    }>();
  if (!order) return { kind: 'order_missing' };
  if (order.status !== 'READY') return { kind: 'not_ready', status: order.status };
  if (order.assigned_rider_id) return { kind: 'already_assigned' };
  const expiryMs = evalExpiryMs(conf);
  if (
    order.is_eval === 1 &&
    expiryMs !== null &&
    order.ready_at !== null &&
    order.ready_at < (await dbNow(db)) - expiryMs
  ) {
    return { kind: 'eval_expired' };
  }

  await expireOverdue(ops, orderId);
  const live = await db
    .prepare(`SELECT id FROM delivery_offers WHERE order_id = ? AND status = 'PENDING' AND expires_at > ${NOW_MS}`)
    .bind(orderId)
    .first<{ id: string }>();
  if (live) return { kind: 'offer_pending', offerId: live.id };

  const now = await dbNow(db);
  const excluded = new Set(
    (
      await db
        .prepare('SELECT DISTINCT rider_id FROM delivery_offers WHERE order_id = ? AND created_at > ?')
        .bind(orderId, now - REOFFER_COOLDOWN_MS)
        .all<{ rider_id: string }>()
    ).results.map((r) => r.rider_id),
  );
  const pickup = { lat: order.pickup_lat, lng: order.pickup_lng };
  const dropoff = { lat: order.delivery_lat, lng: order.delivery_lng };
  const onlineSince = now - conf.riderOfflineAfterSeconds * 1000;

  for (const radiusKm of searchRadii(conf.dispatchRadiusKm, conf.dispatchMaxRadiusKm)) {
    const box = boundingBox(pickup, radiusKm);
    // Nearest first *before* the LIMIT: the SQL orders by an equirectangular
    // distance (exact enough to rank within a few km) and drops excluded or
    // fully booked riders, so a crowded area can never cut the nearest
    // eligible rider. Haversine below gives the exact distance and radius check.
    const lngScale = Math.cos((pickup.lat * Math.PI) / 180);
    const rows = (
      await db
        .prepare(
          `SELECT id, capacity, active_count, last_lat, last_lng, pending FROM (
             SELECT r.id, r.capacity, r.active_count, r.last_lat, r.last_lng,
                    (SELECT count(*) FROM delivery_offers o
                      WHERE o.rider_id = r.id AND o.status = 'PENDING' AND o.expires_at > ?) AS pending,
                    (r.last_lat - ?) * (r.last_lat - ?) + ((r.last_lng - ?) * ?) * ((r.last_lng - ?) * ?) AS d2
               FROM riders r
              WHERE r.status = 'ONLINE' AND r.last_seen_at >= ? AND r.active_count < r.capacity
                AND r.last_lat BETWEEN ? AND ? AND r.last_lng BETWEEN ? AND ?
                AND r.id NOT IN (SELECT value FROM json_each(?))
                AND r.is_eval = ?
           )
           WHERE active_count + pending < capacity
           ORDER BY d2, id
           LIMIT ${MAX_CANDIDATES}`,
        )
        .bind(
          now,
          pickup.lat,
          pickup.lat,
          pickup.lng,
          lngScale,
          pickup.lng,
          lngScale,
          onlineSince,
          box.minLat,
          box.maxLat,
          box.minLng,
          box.maxLng,
          JSON.stringify([...excluded]),
          // Realm isolation: evaluator orders only go to evaluator riders and real orders only to real riders.
          order.is_eval,
        )
        .all<RiderCandRow>()
    ).results;

    const candidates: Candidate[] = rows
      .map((r) => ({
        riderId: r.id,
        distanceKm: haversineKm({ lat: r.last_lat, lng: r.last_lng }, pickup),
        activeCount: r.active_count,
        capacity: r.capacity,
        pendingOffers: r.pending,
      }))
      .filter((c) => c.distanceKm <= radiusKm)
      .sort((a, b) => a.distanceKm - b.distanceKm)
      .slice(0, conf.dispatchCandidateLimit);
    const eligible = candidates.filter(hasFreeSlot);
    if (eligible.length === 0) continue;

    if (conf.batchingEnabled) {
      const single = eligible.filter((c) => c.activeCount === 1).map((c) => c.riderId);
      if (single.length > 0) {
        const carried = (
          await db
            .prepare(
              `SELECT a.rider_id, o.id AS order_id, o.status, o.batch_id, o.assigned_at,
                      r.lat AS pickup_lat, r.lng AS pickup_lng, o.delivery_lat, o.delivery_lng
                 FROM rider_assignments a
                 JOIN orders o ON o.id = a.order_id
                 JOIN restaurants r ON r.id = o.restaurant_id
                WHERE a.status = 'ACTIVE' AND a.rider_id IN (SELECT value FROM json_each(?))`,
            )
            .bind(JSON.stringify(single))
            .all<{
              rider_id: string;
              order_id: string;
              status: string;
              batch_id: string | null;
              assigned_at: number | null;
              pickup_lat: number;
              pickup_lng: number;
              delivery_lat: number;
              delivery_lng: number;
            }>()
        ).results;
        const byRider = new Map<string, CarriedOrder>();
        for (const c of carried) {
          byRider.set(c.rider_id, {
            orderId: c.order_id,
            status: c.status,
            batchId: c.batch_id,
            assignedAt: c.assigned_at === null ? null : new Date(c.assigned_at),
            pickup: { lat: c.pickup_lat, lng: c.pickup_lng },
            dropoff: { lat: c.delivery_lat, lng: c.delivery_lng },
          });
        }
        for (const c of eligible) c.carried = byRider.get(c.riderId) ?? null;
      }
    }

    const demand = await db
      .prepare(
        `SELECT count(*) AS n FROM orders o JOIN restaurants r ON r.id = o.restaurant_id
          WHERE o.status = 'READY' AND o.assigned_rider_id IS NULL
            AND r.lat BETWEEN ? AND ? AND r.lng BETWEEN ? AND ?
            AND r.is_eval = ?`,
      )
      // Realm isolation: surge demand counts only orders from the same realm (evaluator or real).
      .bind(box.minLat, box.maxLat, box.minLng, box.maxLng, order.is_eval)
      .first<{ n: number }>();
    const surge = computeSurge(
      Math.max(1, demand?.n ?? 0),
      eligible.length,
      conf.surgeRatioThreshold,
      conf.surgeEnabled,
    );
    const ranked = rankCandidates(eligible, pickup, dropoff, {
      batching: conf.batchingEnabled,
      rules: {
        maxPickupKm: conf.batchMaxPickupKm,
        maxDropKm: conf.batchMaxDropKm,
        maxDetourKm: conf.batchMaxDetourKm,
        maxWaitSeconds: conf.batchMaxWaitSeconds,
      },
      surge,
      now: new Date(now),
    });
    const best = ranked[0];
    if (!best) continue;

    const offerId = uuid();
    const expiresAt = now + conf.offerTtlSeconds * 1000;
    const attempt = order.dispatch_attempts + 1;
    try {
      const res = await db.batch([
        db
          .prepare(
            `INSERT INTO delivery_offers (id, order_id, rider_id, status, expires_at, distance_km, score, attempt,
                                          batch_with_order_id, surge_level, created_at, updated_at)
             SELECT ?, ?, ?, 'PENDING', ?, ?, ?, ?, ?, ?, ?, ?
              WHERE EXISTS (SELECT 1 FROM orders WHERE id = ? AND status = 'READY' AND assigned_rider_id IS NULL)`,
          )
          .bind(
            offerId,
            orderId,
            best.riderId,
            expiresAt,
            best.distanceKm,
            best.score,
            attempt,
            best.batchWithOrderId ?? null,
            best.surgeLevel ?? null,
            now,
            now,
            orderId,
          ),
        db
          .prepare(
            `UPDATE orders SET dispatch_status = 'OFFERED', dispatch_attempts = dispatch_attempts + 1, updated_at = ?
              WHERE id = ? AND EXISTS (SELECT 1 FROM delivery_offers WHERE id = ?)`,
          )
          .bind(now, orderId, offerId),
        eventIf(
          db,
          {
            orderId,
            type: 'dispatch.offer_created',
            at: now,
            payload: {
              offer_id: offerId,
              attempt,
              expires_at: new Date(expiresAt).toISOString(),
              distance_km: Number(best.distanceKm.toFixed(3)),
              ...(best.batchWithOrderId
                ? { batched: true, batch_with_order_id: best.batchWithOrderId, detour_km: best.detourKm ?? null }
                : {}),
              ...(best.reasons.includes('surge') ? { surge: true, surge_level: best.surgeLevel ?? null } : {}),
            },
          },
          'SELECT 1 FROM delivery_offers WHERE id = ?',
          [offerId],
        ),
      ]);
      if (changes(res[0]!) !== 1) return { kind: 'not_ready', status: 'CHANGED' };
    } catch (err) {
      // One-PENDING-offer-per-order index: another offer exists already.
      if (isUniqueViolation(err)) return { kind: 'offer_pending', offerId: '' };
      throw err;
    }
    ops.offerCreated?.(expiresAt);
    return { kind: 'offered', offerId, riderId: best.riderId, expiresAt, distanceKm: best.distanceKm };
  }

  if (order.dispatch_status !== 'NO_RIDER') {
    const at = await dbNow(db);
    await db.batch([
      db
        .prepare(
          `UPDATE orders SET dispatch_status = 'NO_RIDER', updated_at = ?
            WHERE id = ? AND status = 'READY' AND assigned_rider_id IS NULL AND dispatch_status <> 'NO_RIDER'`,
        )
        .bind(at, orderId),
      eventIf(
        db,
        { orderId, type: 'dispatch.no_rider_available', at },
        "SELECT 1 FROM orders WHERE id = ? AND dispatch_status = 'NO_RIDER' AND updated_at = ?",
        [orderId, at],
      ),
    ]);
  }
  return { kind: 'no_candidates' };
}

// ------------------------------------------------------------------ offers

function assertRider(ctx: AuthContext, riderId: string): void {
  if (ctx.role !== 'rider' || ctx.actorId !== riderId) {
    throw AppError.forbidden('Riders can only act on their own offers', 'FORBIDDEN_OWNERSHIP');
  }
}

interface OfferRow {
  id: string;
  order_id: string;
  rider_id: string;
  status: string;
  batch_with_order_id: string | null;
  expired: number;
}

async function closeOffer(
  ops: OpsCtx,
  offer: OfferRow,
  status: 'EXPIRED' | 'REJECTED' | 'CANCELLED',
  reason: string,
  event: { type: string; reason: string } | null,
  searching: boolean,
): Promise<void> {
  const { db } = ops;
  const now = await dbNow(db);
  await db.batch([
    db
      .prepare(
        `UPDATE delivery_offers SET status = ?, responded_at = ?, response_reason = ?, updated_at = ?
          WHERE id = ? AND status = 'PENDING'`,
      )
      .bind(status, now, reason, now, offer.id),
    ...(searching
      ? [
          db
            .prepare(
              `UPDATE orders SET dispatch_status = 'SEARCHING', updated_at = ?
                WHERE id = ? AND status = 'READY' AND assigned_rider_id IS NULL`,
            )
            .bind(now, offer.order_id),
        ]
      : []),
    ...(event
      ? [
          eventIf(
            db,
            {
              orderId: offer.order_id,
              type: event.type,
              payload: { offer_id: offer.id, reason: event.reason },
              at: now,
            },
            'SELECT 1 FROM delivery_offers WHERE id = ? AND status = ? AND responded_at = ?',
            [offer.id, status, now],
          ),
        ]
      : []),
  ]);
}

export interface AcceptResponse {
  offer_id: string;
  order_id: string;
  status: 'ACCEPTED';
  assignment_id: string | null;
  rider_id: string;
  batch_id: string | null;
  order: OrderJson | null;
}

/**
 * Atomic acceptance. Under the coordinator lock, then in ONE D1 batch whose
 * statements each depend on the previous one having applied:
 *   1. offer PENDING -> ACCEPTED, only if still PENDING and unexpired by the D1 clock
 *   2. rider active_count + 1, only if (1) applied (CHECK active_count <= capacity)
 *   3. ACTIVE assignment insert, only if (1) applied (UNIQUE one ACTIVE per order)
 *   4. order assigned, only if READY and still unassigned and (3) applied
 *   5. rider.assigned event
 */
export async function acceptOffer(
  ops: OpsCtx,
  ctx: AuthContext,
  riderId: string,
  offerId: string,
): Promise<AcceptResponse> {
  assertRider(ctx, riderId);
  const { db } = ops;
  const offer = await db
    .prepare(
      `SELECT id, order_id, rider_id, status, batch_with_order_id, (expires_at <= ${NOW_MS}) AS expired
         FROM delivery_offers WHERE id = ?`,
    )
    .bind(offerId)
    .first<OfferRow>();
  if (!offer || offer.rider_id !== riderId) throw AppError.notFound('Offer not found', 'OFFER_NOT_FOUND');
  const orderId = offer.order_id;

  if (offer.status === 'ACCEPTED') {
    const asg = await db
      .prepare('SELECT id, batch_id FROM rider_assignments WHERE offer_id = ?')
      .bind(offerId)
      .first<{ id: string; batch_id: string | null }>();
    return {
      offer_id: offerId,
      order_id: orderId,
      status: 'ACCEPTED',
      assignment_id: asg?.id ?? null,
      rider_id: riderId,
      batch_id: asg?.batch_id ?? null,
      order: await loadPresented(db, orderId),
    };
  }
  if (offer.status !== 'PENDING') {
    if (offer.status === 'EXPIRED') throw AppError.gone('Offer expired before it was accepted', 'OFFER_EXPIRED');
    throw AppError.conflict(
      `Offer is ${offer.status.toLowerCase()} and can no longer be accepted`,
      'OFFER_NOT_PENDING',
      {
        offer_status: offer.status,
      },
    );
  }

  const order = await loadCore(db, orderId);
  if (offer.expired) {
    // The D1 clock is the only authority: an overdue offer is never accepted,
    // even if the expiry alarm has not fired yet.
    await closeOffer(
      ops,
      offer,
      'EXPIRED',
      'accepted_after_expiry',
      { type: 'dispatch.offer_expired', reason: 'accepted_after_expiry' },
      true,
    );
    await ops.enqueue({ order_id: orderId, trigger: 'offer_expired' });
    throw AppError.gone('Offer expired before it was accepted', 'OFFER_EXPIRED');
  }
  if (!order || order.status !== 'READY') {
    await closeOffer(ops, offer, 'CANCELLED', 'order_not_ready', null, false);
    throw AppError.conflict(`Order is ${order?.status ?? 'MISSING'} and cannot be assigned`, 'ORDER_NOT_READY');
  }
  if (order.assigned_rider_id) {
    await closeOffer(ops, offer, 'CANCELLED', 'order_already_assigned', null, false);
    throw AppError.conflict('Order is already assigned to another rider', 'ORDER_ALREADY_ASSIGNED');
  }
  const rider = await db
    .prepare(
      `SELECT name, capacity, active_count,
              (last_seen_at IS NULL OR last_seen_at < ${NOW_MS} - ?) AS stale
         FROM riders WHERE id = ?`,
    )
    .bind(ops.conf.riderOfflineAfterSeconds * 1000, riderId)
    .first<{ name: string; capacity: number; active_count: number; stale: number }>();
  if (rider && rider.stale) {
    // No GPS for RIDER_OFFLINE_AFTER_SECONDS: the rider is offline and must not
    // receive the order, even if the per-minute sweep has not run yet.
    await closeOffer(
      ops,
      offer,
      'CANCELLED',
      'rider_offline',
      { type: 'dispatch.offer_cancelled', reason: 'rider_offline' },
      true,
    );
    await ops.enqueue({ order_id: orderId, trigger: 'rider_offline' });
    throw AppError.conflict('Rider is offline: send a location update before accepting offers', 'RIDER_OFFLINE');
  }
  if (!rider || rider.active_count >= rider.capacity) {
    await closeOffer(
      ops,
      offer,
      'REJECTED',
      'rider_at_capacity',
      { type: 'dispatch.offer_rejected', reason: 'rider_at_capacity' },
      true,
    );
    await ops.enqueue({ order_id: orderId, trigger: 'capacity' });
    throw AppError.conflict('Rider is at carrying capacity', 'RIDER_AT_CAPACITY');
  }

  // Bonus batching: join the rider's other READY order into a batch.
  let batchId: string | null = null;
  const batchStmts: D1PreparedStatement[] = [];
  if (offer.batch_with_order_id) {
    const other = await db
      .prepare(
        `SELECT a.id FROM rider_assignments a JOIN orders o ON o.id = a.order_id
          WHERE a.order_id = ? AND a.rider_id = ? AND a.status = 'ACTIVE' AND o.status = 'READY' AND o.batch_id IS NULL`,
      )
      .bind(offer.batch_with_order_id, riderId)
      .first<{ id: string }>();
    if (other) {
      batchId = uuid();
      batchStmts.push(
        db
          .prepare(
            'UPDATE orders SET batch_id = ? WHERE id = ? AND EXISTS (SELECT 1 FROM rider_assignments WHERE offer_id = ?)',
          )
          .bind(batchId, offer.batch_with_order_id, offerId),
        db
          .prepare(
            'UPDATE rider_assignments SET batch_id = ? WHERE id = ? AND EXISTS (SELECT 1 FROM rider_assignments WHERE offer_id = ?)',
          )
          .bind(batchId, other.id, offerId),
      );
    }
  }

  const now = await dbNow(db);
  const assignmentId = uuid();
  let res: D1Result[];
  try {
    res = await db.batch([
      db
        .prepare(
          `UPDATE delivery_offers SET status = 'ACCEPTED', responded_at = ?, response_reason = 'accepted', updated_at = ?
            WHERE id = ? AND rider_id = ? AND status = 'PENDING' AND expires_at > ?`,
        )
        .bind(now, now, offerId, riderId, now),
      db
        .prepare(
          `UPDATE riders SET active_count = active_count + 1, updated_at = ?
            WHERE id = ? AND EXISTS (SELECT 1 FROM delivery_offers WHERE id = ? AND status = 'ACCEPTED' AND responded_at = ?)`,
        )
        .bind(now, riderId, offerId, now),
      db
        .prepare(
          `INSERT INTO rider_assignments (id, order_id, rider_id, offer_id, status, batch_id, assigned_at, created_at, updated_at)
           SELECT ?, ?, ?, ?, 'ACTIVE', ?, ?, ?, ?
            WHERE EXISTS (SELECT 1 FROM delivery_offers WHERE id = ? AND status = 'ACCEPTED' AND responded_at = ?)`,
        )
        .bind(assignmentId, orderId, riderId, offerId, batchId, now, now, now, offerId, now),
      db
        .prepare(
          `UPDATE orders SET assigned_rider_id = ?, assigned_at = ?, dispatch_status = 'ASSIGNED', batch_id = ?, updated_at = ?
            WHERE id = ? AND status = 'READY' AND assigned_rider_id IS NULL
              AND EXISTS (SELECT 1 FROM rider_assignments WHERE id = ? AND status = 'ACTIVE')`,
        )
        .bind(riderId, now, batchId, now, orderId, assignmentId),
      ...batchStmts,
      eventIf(
        db,
        {
          orderId,
          type: 'rider.assigned',
          actorRole: 'rider',
          actorId: riderId,
          at: now,
          payload: {
            rider_id: riderId,
            rider_name: rider.name,
            assignment_id: assignmentId,
            ...(batchId ? { batch_id: batchId } : {}),
          },
        },
        'SELECT 1 FROM orders WHERE id = ? AND assigned_rider_id = ? AND assigned_at = ?',
        [orderId, riderId, now],
      ),
    ]);
  } catch (err) {
    // Final safeguards: CHECK active_count <= capacity, one ACTIVE assignment /
    // one ACCEPTED offer per order. The whole batch rolled back.
    if (isUniqueViolation(err))
      throw AppError.conflict('Order is already assigned to another rider', 'ORDER_ALREADY_ASSIGNED');
    if (/CHECK constraint failed/i.test(String(err)))
      throw AppError.conflict('Rider is at carrying capacity', 'RIDER_AT_CAPACITY');
    throw err;
  }
  if (changes(res[0]!) !== 1 || changes(res[3]!) !== 1) {
    throw AppError.conflict('Offer could not be accepted; it changed concurrently', 'OFFER_NOT_PENDING');
  }
  return {
    offer_id: offerId,
    order_id: orderId,
    status: 'ACCEPTED',
    assignment_id: assignmentId,
    rider_id: riderId,
    batch_id: batchId,
    order: await loadPresented(db, orderId),
  };
}

export async function rejectOffer(ops: OpsCtx, ctx: AuthContext, riderId: string, offerId: string, reason?: string) {
  assertRider(ctx, riderId);
  const { db } = ops;
  const offer = await db
    .prepare(
      'SELECT id, order_id, rider_id, status, batch_with_order_id, 0 AS expired FROM delivery_offers WHERE id = ?',
    )
    .bind(offerId)
    .first<OfferRow>();
  if (!offer || offer.rider_id !== riderId) throw AppError.notFound('Offer not found', 'OFFER_NOT_FOUND');
  if (offer.status !== 'PENDING') {
    throw AppError.conflict(
      `Offer is ${offer.status.toLowerCase()} and can no longer be rejected`,
      'OFFER_NOT_PENDING',
    );
  }
  await closeOffer(
    ops,
    offer,
    'REJECTED',
    reason ? `rider: ${reason}` : 'rider_rejected',
    { type: 'dispatch.offer_rejected', reason: 'rider_rejected' },
    true,
  );
  await ops.enqueue({ order_id: offer.order_id, trigger: 'offer_rejected' });
  return { offer_id: offerId, order_id: offer.order_id, status: 'REJECTED' as const };
}

// ---------------------------------------------------------------- payments

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export type WebhookOutcome =
  | { kind: 'processed'; orderId: string; paymentStatus: string; orderStatus: string }
  | { kind: 'ignored'; orderId: string | null; reason: string }
  | { kind: 'duplicate' }
  | { kind: 'order_not_found' }
  | { kind: 'amount_mismatch'; expected: number; received: number };

/**
 * Applies a VERIFIED webhook exactly once: the event-id primary key and the
 * payment/order updates are one D1 batch, under the coordinator lock.
 */
export async function applyPaymentEvent(
  ops: OpsCtx,
  event: WebhookEvent,
  signatureTimestamp: number,
): Promise<WebhookOutcome> {
  const { db, conf } = ops;
  const orderId = UUID.test(event.data.order_id) ? event.data.order_id.toLowerCase() : null;
  const seen = await db.prepare('SELECT 1 AS x FROM payment_events WHERE event_id = ?').bind(event.id).first();
  if (seen) return { kind: 'duplicate' };
  const order = orderId ? await loadCore(db, orderId) : null;
  const now = await dbNow(db);

  const insertEvent = (status: 'PROCESSED' | 'IGNORED' | 'REJECTED', reason: string | null) =>
    db
      .prepare(
        `INSERT INTO payment_events (event_id, type, order_id, amount, status, status_reason, signature_timestamp, payload, received_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .bind(
        event.id,
        event.type,
        order ? order.id : null,
        Math.round(event.data.amount),
        status,
        reason,
        signatureTimestamp,
        JSON.stringify(event),
        now,
      );

  const run = async (stmts: D1PreparedStatement[]): Promise<boolean> => {
    try {
      await db.batch(stmts);
      return true;
    } catch (err) {
      if (isUniqueViolation(err)) return false; // concurrent duplicate (primary key)
      throw err;
    }
  };

  if (!order) {
    if (!(await run([insertEvent('REJECTED', 'order_not_found')]))) return { kind: 'duplicate' };
    return { kind: 'order_not_found' };
  }
  if (event.type !== 'payment.succeeded' && event.type !== 'payment.failed') {
    if (!(await run([insertEvent('IGNORED', `unsupported_type:${event.type}`)]))) return { kind: 'duplicate' };
    return { kind: 'ignored', orderId: order.id, reason: 'unsupported_event_type' };
  }
  if (!Number.isInteger(event.data.amount) || event.data.amount !== order.total) {
    if (!(await run([insertEvent('REJECTED', 'amount_mismatch')]))) return { kind: 'duplicate' };
    return { kind: 'amount_mismatch', expected: order.total, received: event.data.amount };
  }

  if (event.type === 'payment.failed') {
    if (order.payment_status === 'SUCCEEDED') {
      if (!(await run([insertEvent('IGNORED', 'already_succeeded')]))) return { kind: 'duplicate' };
      return { kind: 'ignored', orderId: order.id, reason: 'already_succeeded' };
    }
    const ok = await run([
      insertEvent('PROCESSED', null),
      db
        .prepare(
          "UPDATE payments SET status = 'FAILED', failed_at = ?, provider_event_id = ?, updated_at = ? WHERE order_id = ?",
        )
        .bind(now, event.id, now, order.id),
      db
        .prepare(
          "UPDATE orders SET payment_status = 'FAILED', updated_at = ? WHERE id = ? AND payment_status <> 'SUCCEEDED'",
        )
        .bind(now, order.id),
      orderEventStmt(db, {
        orderId: order.id,
        type: 'payment.failed',
        payload: { event_id: event.id, amount: event.data.amount },
        at: now,
      }),
    ]);
    if (!ok) return { kind: 'duplicate' };
    return { kind: 'processed', orderId: order.id, paymentStatus: 'FAILED', orderStatus: order.status };
  }

  if (order.payment_status === 'SUCCEEDED') {
    if (!(await run([insertEvent('IGNORED', 'already_succeeded')]))) return { kind: 'duplicate' };
    return { kind: 'ignored', orderId: order.id, reason: 'already_paid' };
  }
  const autoAccept = conf.autoAcceptOnPayment && order.status === 'PLACED';
  const orderStatus = autoAccept ? 'ACCEPTED' : order.status;
  const ok = await run([
    insertEvent('PROCESSED', order.status === 'CANCELLED' ? 'order_cancelled_refund_required' : null),
    db
      .prepare(
        "UPDATE payments SET status = 'SUCCEEDED', succeeded_at = ?, provider_event_id = ?, updated_at = ? WHERE order_id = ?",
      )
      .bind(now, event.id, now, order.id),
    db
      .prepare(
        `UPDATE orders SET payment_status = 'SUCCEEDED', paid_at = ?, updated_at = ?
           ${autoAccept ? ", status = 'ACCEPTED', accepted_at = ?" : ''}
         WHERE id = ? AND payment_status <> 'SUCCEEDED'`,
      )
      .bind(...(autoAccept ? [now, now, now] : [now, now]), order.id),
    orderEventStmt(db, {
      orderId: order.id,
      type: 'payment.succeeded',
      payload: { event_id: event.id, amount: event.data.amount },
      at: now,
    }),
    ...(autoAccept
      ? [
          orderEventStmt(db, {
            orderId: order.id,
            type: 'order.status_changed',
            fromStatus: order.status,
            toStatus: 'ACCEPTED',
            actorRole: 'admin',
            actorId: 'payment-webhook',
            payload: { reason: 'auto_accept_on_payment' },
            at: now,
          }),
        ]
      : []),
  ]);
  if (!ok) return { kind: 'duplicate' };
  return { kind: 'processed', orderId: order.id, paymentStatus: 'SUCCEEDED', orderStatus };
}

// ----------------------------------------------------------- maintenance

/**
 * Riders silent for RIDER_OFFLINE_AFTER_SECONDS go OFFLINE and their pending
 * offers are cancelled. Dispatch also filters by last_seen_at at query time,
 * so correctness never depends on how often this runs.
 */
export async function sweepOfflineRiders(ops: OpsCtx): Promise<{ riders: string[]; orders: string[] }> {
  const { db, conf } = ops;
  const now = await dbNow(db);
  const stale = (
    await db
      .prepare(
        `UPDATE riders SET status = 'OFFLINE', updated_at = ?
          WHERE status = 'ONLINE' AND (last_seen_at IS NULL OR last_seen_at < ?) RETURNING id`,
      )
      .bind(now, now - conf.riderOfflineAfterSeconds * 1000)
      .all<{ id: string }>()
  ).results.map((r) => r.id);
  if (stale.length === 0) return { riders: [], orders: [] };
  const offers = (
    await db
      .prepare(
        `SELECT id, order_id, rider_id, status, batch_with_order_id, 0 AS expired FROM delivery_offers
          WHERE status = 'PENDING' AND rider_id IN (SELECT value FROM json_each(?))`,
      )
      .bind(JSON.stringify(stale))
      .all<OfferRow>()
  ).results;
  for (const o of offers) {
    await closeOffer(
      ops,
      o,
      'CANCELLED',
      'rider_offline',
      { type: 'dispatch.offer_cancelled', reason: 'rider_offline' },
      true,
    );
  }
  return { riders: stale, orders: [...new Set(offers.map((o) => o.order_id))] };
}

/**
 * A rider switches themselves OFFLINE: no new offers (dispatch filters on
 * status), and their PENDING offers are cancelled and re-dispatched now
 * instead of waiting for the 30 s expiry. Active deliveries are unaffected.
 */
export async function goOffline(
  ops: OpsCtx,
  riderId: string,
): Promise<{ status: 'OFFLINE'; offers_cancelled: number }> {
  const { db } = ops;
  const now = await dbNow(db);
  await db.prepare("UPDATE riders SET status = 'OFFLINE', updated_at = ? WHERE id = ?").bind(now, riderId).run();
  const offers = (
    await db
      .prepare(
        `SELECT id, order_id, rider_id, status, batch_with_order_id, 0 AS expired FROM delivery_offers
          WHERE status = 'PENDING' AND rider_id = ?`,
      )
      .bind(riderId)
      .all<OfferRow>()
  ).results;
  for (const o of offers) {
    await closeOffer(
      ops,
      o,
      'CANCELLED',
      'rider_offline',
      { type: 'dispatch.offer_cancelled', reason: 'rider_offline' },
      true,
    );
  }
  // Re-dispatch goes through the queue, never inside this HTTP request.
  for (const orderId of new Set(offers.map((o) => o.order_id))) {
    await ops.enqueue({ order_id: orderId, trigger: 'rider_offline' });
  }
  return { status: 'OFFLINE', offers_cancelled: offers.length };
}

/**
 * Offer-expiry alarm: expires overdue offers by the D1 clock and queues each
 * affected order for dispatch to the next rider (the queue consumer offers it).
 */
export async function expireAndRequeue(ops: OpsCtx): Promise<string[]> {
  const orders = await expireOverdue(ops);
  for (const orderId of orders) await ops.enqueue({ order_id: orderId, trigger: 'offer_expired' });
  return orders;
}

/**
 * Cron sweep (every minute): riders silent for RIDER_OFFLINE_AFTER_SECONDS go
 * OFFLINE and their offers are cancelled, overdue offers expire, and READY
 * orders without a live offer (lost message, no rider earlier) are queued for
 * dispatch again. Dispatch itself always runs in the queue consumer.
 */
export async function maintain(ops: OpsCtx): Promise<{
  riders_offline: number;
  offers_expired: number;
  requeued: string[];
}> {
  const offline = await sweepOfflineRiders(ops);
  const expired = await expireOverdue(ops);
  const offlineOrders = new Set(offline.orders);
  const expiredOrders = new Set(expired);
  const redo = new Set([...offline.orders, ...expired, ...(await stuckOrders(ops))]);
  for (const orderId of redo) {
    const trigger = offlineOrders.has(orderId)
      ? 'rider_offline'
      : expiredOrders.has(orderId)
        ? 'offer_expired'
        : 'recovery';
    await ops.enqueue({ order_id: orderId, trigger });
  }
  return { riders_offline: offline.riders.length, offers_expired: expired.length, requeued: [...redo] };
}

/**
 * READY, unassigned orders with no live offer (lost queue message, no rider earlier).
 * Evaluator orders past the evaluator dispatch expiry are left out; real orders never are.
 */
export async function stuckOrders(ops: OpsCtx, minAgeMs = 10_000, limit = 25): Promise<string[]> {
  const expiryMs = evalExpiryMs(ops.conf);
  return (
    await ops.db
      .prepare(
        `SELECT o.id FROM orders o
          WHERE o.status = 'READY' AND o.assigned_rider_id IS NULL AND o.ready_at < ${NOW_MS} - ?
            AND NOT EXISTS (SELECT 1 FROM delivery_offers d WHERE d.order_id = o.id AND d.status = 'PENDING')
            ${
              expiryMs === null
                ? ''
                : `AND NOT (o.ready_at < ${NOW_MS} - ? AND EXISTS (SELECT 1 FROM restaurants r WHERE r.id = o.restaurant_id AND r.is_eval = 1))`
            }
          ORDER BY o.ready_at LIMIT ?`,
      )
      .bind(minAgeMs, ...(expiryMs === null ? [] : [expiryMs]), limit)
      .all<{ id: string }>()
  ).results.map((r) => r.id);
}

export async function nextOfferExpiry(db: D1Database): Promise<number | null> {
  const row = await db
    .prepare("SELECT MIN(expires_at) AS t FROM delivery_offers WHERE status = 'PENDING'")
    .first<{ t: number | null }>();
  return row?.t ?? null;
}

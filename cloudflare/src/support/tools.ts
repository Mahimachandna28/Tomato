import { haversineKm } from '../../../src/common/utils/geo';
import { classifyDelay, type DelayResult } from '../../../src/modules/support/delay-classifier';
import type { ToolOutput, ToolScope } from '../../../src/modules/support/tool-specs';
import { travelSeconds } from '../../../src/modules/tracking/eta';
import type { Config } from '../env';
import { iso, json, NOW_MS, uuid } from '../lib/db';
import { etaConfig, etaFromRow, TRACK_ROW_SQL, type TrackRow } from '../tracking/eta';

/**
 * The support assistant's tools on D1. Same names, inputs and outputs as
 * src/modules/support/tools.ts. Every tool reads real rows, is scoped to the
 * one order + customer fixed by the authenticated request, and returns
 * { ok: false } instead of guessing.
 */
interface ScopedOrder {
  id: string;
  status: string;
  payment_status: string;
  dispatch_status: string;
  total: number;
  currency: string;
  cancel_reason: string | null;
  assigned_rider_id: string | null;
  delivery_lat: number;
  delivery_lng: number;
  created_at: number;
  paid_at: number | null;
  accepted_at: number | null;
  ready_at: number | null;
  assigned_at: number | null;
  picked_up_at: number | null;
  delivered_at: number | null;
  cancelled_at: number | null;
  restaurant_id: string;
  restaurant_name: string;
  restaurant_lat: number;
  restaurant_lng: number;
  prep_minutes: number;
  rider_name: string | null;
  rider_lat: number | null;
  rider_lng: number | null;
  rider_seen_at: number | null;
  now: number;
}

const notFound = (): ToolOutput => ({
  ok: false,
  error: 'ORDER_NOT_FOUND',
  message: 'No order with that id exists for this customer.',
});

/**
 * The customer id the external model sees and passes back to the tools: a fixed alias
 * for "the customer of this request". The real id never leaves the server; the tools
 * are already scoped to the authenticated customer, and any other id is refused.
 */
export const CUSTOMER_ALIAS = 'current-customer';
/** Likewise for the order: the model sees this reference, never the order's UUID. */
export const ORDER_ALIAS = 'current-order';

export class SupportTools {
  constructor(
    private readonly db: D1Database,
    private readonly conf: Config,
    private readonly scope: ToolScope,
  ) {}

  private async load(orderId: unknown, customerId?: unknown): Promise<ScopedOrder | null> {
    if (typeof orderId !== 'string' || (orderId !== this.scope.orderId && orderId !== ORDER_ALIAS)) return null;
    if (customerId !== undefined && customerId !== this.scope.customerId && customerId !== CUSTOMER_ALIAS) return null;
    return this.db
      .prepare(
        `SELECT o.*, r.id AS restaurant_id, r.name AS restaurant_name, r.lat AS restaurant_lat, r.lng AS restaurant_lng,
                r.prep_minutes, rd.name AS rider_name, rd.last_lat AS rider_lat, rd.last_lng AS rider_lng,
                rd.last_seen_at AS rider_seen_at, ${NOW_MS} AS now
           FROM orders o JOIN restaurants r ON r.id = o.restaurant_id
           LEFT JOIN riders rd ON rd.id = o.assigned_rider_id
          WHERE o.id = ? AND o.customer_id = ?`,
      )
      .bind(this.scope.orderId, this.scope.customerId)
      .first<ScopedOrder>();
  }

  async getCustomerOrder(input: Record<string, unknown>): Promise<ToolOutput> {
    const o = await this.load(input.orderId, input.customerId);
    if (!o) return notFound();
    const [items, track] = await this.db.batch([
      this.db
        .prepare('SELECT name, quantity, unit_price FROM order_items WHERE order_id = ? ORDER BY created_at, rowid')
        .bind(o.id),
      this.db.prepare(TRACK_ROW_SQL).bind(o.id),
    ]);
    const row = (track!.results as TrackRow[])[0];
    const eta = row ? etaFromRow(row, this.conf) : null;
    return {
      ok: true,
      data: {
        order_id: o.id,
        status: o.status,
        payment_status: o.payment_status,
        dispatch_status: o.dispatch_status,
        total: o.total,
        currency: o.currency,
        restaurant: { id: o.restaurant_id, name: o.restaurant_name },
        items: items!.results,
        rider: o.assigned_rider_id ? { id: o.assigned_rider_id, name: o.rider_name } : null,
        cancel_reason: o.cancel_reason,
        timestamps: {
          placed_at: iso(o.created_at),
          paid_at: iso(o.paid_at),
          accepted_at: iso(o.accepted_at),
          ready_at: iso(o.ready_at),
          assigned_at: iso(o.assigned_at),
          picked_up_at: iso(o.picked_up_at),
          delivered_at: iso(o.delivered_at),
          cancelled_at: iso(o.cancelled_at),
        },
        eta: eta
          ? {
              eta_seconds: eta.eta_seconds,
              eta_at: eta.eta_at,
              stage: eta.stage,
              confidence: eta.confidence,
              note: eta.disclaimer,
            }
          : null,
      },
    };
  }

  async getLatestRiderLocation(input: Record<string, unknown>): Promise<ToolOutput> {
    const o = await this.load(input.orderId, input.customerId);
    if (!o) return notFound();
    if (o.status === 'DELIVERED' || o.status === 'CANCELLED') {
      return { ok: true, data: { available: false, reason: 'order_completed', status: o.status } };
    }
    if (!o.assigned_rider_id)
      return { ok: true, data: { available: false, reason: 'no_rider_assigned', status: o.status } };
    if (o.rider_lat === null || o.rider_lng === null || o.rider_seen_at === null) {
      return { ok: true, data: { available: false, reason: 'no_location_reported', status: o.status } };
    }
    const ageSeconds = Math.max(0, Math.round((o.now - o.rider_seen_at) / 1000));
    const pickedUp = o.status === 'PICKED_UP';
    const target = pickedUp
      ? { lat: o.delivery_lat, lng: o.delivery_lng }
      : { lat: o.restaurant_lat, lng: o.restaurant_lng };
    return {
      ok: true,
      data: {
        available: true,
        rider_id: o.assigned_rider_id,
        lat: o.rider_lat,
        lng: o.rider_lng,
        recorded_at: iso(o.rider_seen_at),
        age_seconds: ageSeconds,
        stale: ageSeconds > this.conf.riderOfflineAfterSeconds,
        heading_to: pickedUp ? 'customer' : 'restaurant',
        straight_line_km_to_target: Number(haversineKm({ lat: o.rider_lat, lng: o.rider_lng }, target).toFixed(2)),
      },
    };
  }

  async getOrderTimeline(input: Record<string, unknown>): Promise<ToolOutput> {
    const o = await this.load(input.orderId, input.customerId);
    if (!o) return notFound();
    const events = (
      await this.db
        .prepare(
          'SELECT id, type, from_status, to_status, actor_role, created_at FROM order_events WHERE order_id = ? ORDER BY id LIMIT 200',
        )
        .bind(o.id)
        .all<{
          id: number;
          type: string;
          from_status: string | null;
          to_status: string | null;
          actor_role: string | null;
          created_at: number;
        }>()
    ).results;
    return {
      ok: true,
      data: {
        order_id: o.id,
        events: events.map((e) => ({
          id: String(e.id),
          type: e.type,
          from_status: e.from_status,
          to_status: e.to_status,
          actor_role: e.actor_role,
          at: iso(e.created_at),
        })),
      },
    };
  }

  /** Classifies the delay deterministically and stores the result (delay_classifications). */
  async classifyDelay(
    input: Record<string, unknown>,
  ): Promise<ToolOutput & { classification?: DelayResult & { id: string } }> {
    const o = await this.load(input.orderId);
    if (!o) return notFound();
    let fixAge: number | null = null;
    if (o.assigned_rider_id && (o.status === 'READY' || o.status === 'PICKED_UP')) {
      fixAge = o.rider_seen_at !== null ? Math.max(0, (o.now - o.rider_seen_at) / 1000) : null;
    }
    const d = (ms: number | null) => (ms === null ? null : new Date(ms));
    const transitMinutes =
      travelSeconds(
        haversineKm({ lat: o.restaurant_lat, lng: o.restaurant_lng }, { lat: o.delivery_lat, lng: o.delivery_lng }),
        etaConfig(this.conf),
      ) / 60;
    const result = classifyDelay({
      status: o.status as never,
      paymentStatus: o.payment_status as never,
      dispatchStatus: o.dispatch_status,
      createdAt: new Date(o.created_at),
      paidAt: d(o.paid_at),
      acceptedAt: d(o.accepted_at),
      readyAt: d(o.ready_at),
      assignedAt: d(o.assigned_at),
      pickedUpAt: d(o.picked_up_at),
      deliveredAt: d(o.delivered_at),
      cancelledAt: d(o.cancelled_at),
      prepMinutes: o.prep_minutes || this.conf.defaultPrepMinutes,
      transitMinutes,
      riderFixAgeSeconds: fixAge,
      riderOfflineAfterSeconds: this.conf.riderOfflineAfterSeconds,
      slaMinutes: this.conf.deliverySlaMinutes,
      now: new Date(o.now),
    });
    const id = uuid();
    await this.db
      .prepare(
        'INSERT INTO delay_classifications (id, order_id, is_late, primary_reason, minutes_late, reasons, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
      )
      .bind(
        id,
        o.id,
        result.is_late ? 1 : 0,
        result.primary_reason,
        Math.round(result.minutes_late),
        json(result.reasons),
        o.now,
      )
      .run();
    const classification = { id, ...result };
    return { ok: true, data: { order_id: o.id, status: o.status, ...classification }, classification };
  }

  run(name: string, input: unknown): Promise<ToolOutput & { classification?: DelayResult & { id: string } }> {
    const args = input && typeof input === 'object' && !Array.isArray(input) ? (input as Record<string, unknown>) : {};
    switch (name) {
      case 'getCustomerOrder':
        return this.getCustomerOrder(args);
      case 'getLatestRiderLocation':
        return this.getLatestRiderLocation(args);
      case 'getOrderTimeline':
        return this.getOrderTimeline(args);
      case 'classifyDelay':
        return this.classifyDelay(args);
      default:
        return Promise.resolve({ ok: false, error: 'UNKNOWN_TOOL', message: `Unknown tool ${name}` });
    }
  }
}

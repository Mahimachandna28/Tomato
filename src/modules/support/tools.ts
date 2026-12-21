import { env } from '../../config/env';
import { haversineKm } from '../../common/utils/geo';
import { prisma } from '../../database/prisma';
import { locationStore } from '../riders/location.store';
import { travelSeconds } from '../tracking/eta';
import { etaConfig, trackingService } from '../tracking/tracking.service';
import { classifyDelay, type DelayResult } from './delay-classifier';

/**
 * Backend tools the support assistant may call. Every tool:
 *  - reads real PostgreSQL / Redis state (no generated data),
 *  - is scoped to ONE order and ONE customer fixed by the authenticated
 *    request, so a model-supplied id can never widen access,
 *  - returns `{ ok: false, error }` instead of throwing, so the model sees
 *    "not available" rather than guessing.
 */
export interface ToolScope {
  orderId: string;
  customerId: string;
}

export type ToolOutput = { ok: true; data: Record<string, unknown> } | { ok: false; error: string; message: string };

export interface ToolSpec {
  name: SupportToolName;
  description: string;
  input_schema: {
    type: 'object';
    properties: Record<string, { type: string; description: string }>;
    required: string[];
    additionalProperties: false;
  };
}

export const SUPPORT_TOOL_NAMES = [
  'getCustomerOrder',
  'getLatestRiderLocation',
  'getOrderTimeline',
  'classifyDelay',
] as const;
export type SupportToolName = (typeof SUPPORT_TOOL_NAMES)[number];

const orderIdProp = { type: 'string', description: 'UUID of the order being discussed.' };
const customerIdProp = { type: 'string', description: 'UUID of the customer who owns the order.' };

export const TOOL_SPECS: ToolSpec[] = [
  {
    name: 'getCustomerOrder',
    description:
      'Returns the order (status, payment status, total, items, restaurant, key timestamps and the current ETA estimate). ' +
      'Call this first for any question about the order.',
    input_schema: {
      type: 'object',
      properties: { orderId: orderIdProp, customerId: customerIdProp },
      required: ['orderId', 'customerId'],
      additionalProperties: false,
    },
  },
  {
    name: 'getLatestRiderLocation',
    description:
      "Returns the assigned rider's latest GPS fix and its age. Returns available=false when no rider is assigned " +
      'or the order is already delivered or cancelled (location is not shared after delivery).',
    input_schema: {
      type: 'object',
      properties: { orderId: orderIdProp, customerId: customerIdProp },
      required: ['orderId', 'customerId'],
      additionalProperties: false,
    },
  },
  {
    name: 'getOrderTimeline',
    description:
      'Returns the ordered list of recorded events for the order (status changes, payment, rider assignment).',
    input_schema: {
      type: 'object',
      properties: { orderId: orderIdProp, customerId: customerIdProp },
      required: ['orderId', 'customerId'],
      additionalProperties: false,
    },
  },
  {
    name: 'classifyDelay',
    description:
      'Deterministically classifies whether the order is late and why, from its recorded timestamps. ' +
      'Use it for any question about lateness or waiting. The classification is stored for operations reporting.',
    input_schema: {
      type: 'object',
      properties: { orderId: orderIdProp },
      required: ['orderId'],
      additionalProperties: false,
    },
  },
];

const notFound = (): ToolOutput => ({
  ok: false,
  error: 'ORDER_NOT_FOUND',
  message: 'No order with that id exists for this customer.',
});

/** Loads the order only if it is the scoped order AND belongs to the scoped customer. */
async function loadScopedOrder(scope: ToolScope, orderId: unknown, customerId?: unknown) {
  if (typeof orderId !== 'string' || orderId !== scope.orderId) return null;
  if (customerId !== undefined && customerId !== scope.customerId) return null;
  const order = await prisma.order.findFirst({
    where: { id: scope.orderId, customerId: scope.customerId },
    include: {
      items: true,
      restaurant: { select: { id: true, name: true, lat: true, lng: true, prepMinutes: true } },
      assignedRider: { select: { id: true, name: true } },
    },
  });
  return order;
}

const iso = (d: Date | null | undefined) => (d ? d.toISOString() : null);

export async function getCustomerOrder(scope: ToolScope, input: Record<string, unknown>): Promise<ToolOutput> {
  const o = await loadScopedOrder(scope, input.orderId, input.customerId);
  if (!o) return notFound();
  const eta = await trackingService.etaFor(o.id, true);
  return {
    ok: true,
    data: {
      order_id: o.id,
      status: o.status,
      payment_status: o.paymentStatus,
      dispatch_status: o.dispatchStatus,
      total: o.total,
      currency: o.currency,
      restaurant: { id: o.restaurant.id, name: o.restaurant.name },
      items: o.items.map((it) => ({ name: it.name, quantity: it.quantity, unit_price: it.unitPrice })),
      rider: o.assignedRider ? { id: o.assignedRider.id, name: o.assignedRider.name } : null,
      cancel_reason: o.cancelReason,
      timestamps: {
        placed_at: iso(o.createdAt),
        paid_at: iso(o.paidAt),
        accepted_at: iso(o.acceptedAt),
        ready_at: iso(o.readyAt),
        assigned_at: iso(o.assignedAt),
        picked_up_at: iso(o.pickedUpAt),
        delivered_at: iso(o.deliveredAt),
        cancelled_at: iso(o.cancelledAt),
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

export async function getLatestRiderLocation(scope: ToolScope, input: Record<string, unknown>): Promise<ToolOutput> {
  const o = await loadScopedOrder(scope, input.orderId, input.customerId);
  if (!o) return notFound();
  if (o.status === 'DELIVERED' || o.status === 'CANCELLED') {
    return { ok: true, data: { available: false, reason: 'order_completed', status: o.status } };
  }
  if (!o.assignedRiderId)
    return { ok: true, data: { available: false, reason: 'no_rider_assigned', status: o.status } };
  const [fix, now] = await Promise.all([locationStore.getFix(o.assignedRiderId), locationStore.nowMs()]);
  if (!fix) return { ok: true, data: { available: false, reason: 'no_location_reported', status: o.status } };
  const ageSeconds = Math.max(0, Math.round((now - fix.ts) / 1000));
  const target = o.status === 'PICKED_UP' ? { lat: o.deliveryLat, lng: o.deliveryLng } : o.restaurant;
  return {
    ok: true,
    data: {
      available: true,
      rider_id: o.assignedRiderId,
      lat: fix.lat,
      lng: fix.lng,
      recorded_at: new Date(fix.ts).toISOString(),
      age_seconds: ageSeconds,
      stale: ageSeconds > env.RIDER_OFFLINE_AFTER_SECONDS,
      heading_to: o.status === 'PICKED_UP' ? 'customer' : 'restaurant',
      straight_line_km_to_target: Number(haversineKm(fix, target).toFixed(2)),
    },
  };
}

export async function getOrderTimeline(scope: ToolScope, input: Record<string, unknown>): Promise<ToolOutput> {
  const o = await loadScopedOrder(scope, input.orderId, input.customerId);
  if (!o) return notFound();
  const events = await prisma.orderEvent.findMany({ where: { orderId: o.id }, orderBy: { id: 'asc' }, take: 200 });
  return {
    ok: true,
    data: {
      order_id: o.id,
      events: events.map((e) => ({
        id: e.id.toString(),
        type: e.type,
        from_status: e.fromStatus,
        to_status: e.toStatus,
        actor_role: e.actorRole,
        at: e.createdAt.toISOString(),
      })),
    },
  };
}

/** Classifies and persists the result (delay_classifications). */
export async function classifyOrderDelay(
  scope: ToolScope,
  input: Record<string, unknown>,
): Promise<ToolOutput & { classification?: DelayResult & { id: string } }> {
  const o = await loadScopedOrder(scope, input.orderId);
  if (!o) return notFound();
  let fixAge: number | null = null;
  if (o.assignedRiderId && (o.status === 'READY' || o.status === 'PICKED_UP')) {
    const [fix, now] = await Promise.all([locationStore.getFix(o.assignedRiderId), locationStore.nowMs()]);
    fixAge = fix ? Math.max(0, (now - fix.ts) / 1000) : null;
  }
  const transitMinutes =
    travelSeconds(haversineKm(o.restaurant, { lat: o.deliveryLat, lng: o.deliveryLng }), etaConfig) / 60;
  const result = classifyDelay({
    status: o.status,
    paymentStatus: o.paymentStatus,
    dispatchStatus: o.dispatchStatus,
    createdAt: o.createdAt,
    paidAt: o.paidAt,
    acceptedAt: o.acceptedAt,
    readyAt: o.readyAt,
    assignedAt: o.assignedAt,
    pickedUpAt: o.pickedUpAt,
    deliveredAt: o.deliveredAt,
    cancelledAt: o.cancelledAt,
    prepMinutes: o.restaurant.prepMinutes || env.DEFAULT_PREP_MINUTES,
    transitMinutes,
    riderFixAgeSeconds: fixAge,
    riderOfflineAfterSeconds: env.RIDER_OFFLINE_AFTER_SECONDS,
    slaMinutes: env.DELIVERY_SLA_MINUTES,
    now: new Date(),
  });
  const row = await prisma.delayClassification.create({
    data: {
      orderId: o.id,
      isLate: result.is_late,
      primaryReason: result.primary_reason,
      minutesLate: Math.round(result.minutes_late),
      reasons: result.reasons as unknown as object,
    },
  });
  const classification = { id: row.id, ...result };
  return { ok: true, data: { order_id: o.id, status: o.status, ...classification }, classification };
}

export async function runTool(
  scope: ToolScope,
  name: string,
  input: unknown,
): Promise<ToolOutput & { classification?: DelayResult & { id: string } }> {
  const args = input && typeof input === 'object' && !Array.isArray(input) ? (input as Record<string, unknown>) : {};
  switch (name) {
    case 'getCustomerOrder':
      return getCustomerOrder(scope, args);
    case 'getLatestRiderLocation':
      return getLatestRiderLocation(scope, args);
    case 'getOrderTimeline':
      return getOrderTimeline(scope, args);
    case 'classifyDelay':
      return classifyOrderDelay(scope, args);
    default:
      return { ok: false, error: 'UNKNOWN_TOOL', message: `Unknown tool ${name}` };
  }
}

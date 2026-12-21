import type { OrderEvent } from '@prisma/client';
import { env } from '../../config/env';
import { logger } from '../../config/logger';
import { eventBus, type OrderEventMessage } from '../../common/utils/event-bus';
import { prisma } from '../../database/prisma';
import { redis } from '../../database/redis';
import { toMessage } from '../orders/order-events';
import { locationStore } from '../riders/location.store';
import { computeEta, DEFAULT_ETA_CONFIG, type EtaConfig, type EtaResult } from './eta';

export const trackChannel = (orderId: string) => `tl:track:${orderId}`;
const lastEtaKey = (orderId: string) => `tl:order:${orderId}:eta`;

export const etaConfig: EtaConfig = {
  ...DEFAULT_ETA_CONFIG,
  speedKmph: env.RIDER_SPEED_KMPH,
  roadFactor: env.ROAD_DISTANCE_FACTOR,
  handoverMinutes: env.HANDOVER_MINUTES,
  staleFixSeconds: env.RIDER_OFFLINE_AFTER_SECONDS,
};

/** Messages carried on the per-order Redis channel to every API instance's SSE gateway. */
export type TrackMessage =
  | { kind: 'order_event'; event: OrderEventMessage }
  | { kind: 'location'; order_id: string; rider_id: string; lat: number; lng: number; recorded_at: string }
  | { kind: 'eta'; order_id: string; eta: EtaResult };

interface OrderCtx {
  status: OrderEvent['toStatus'] & string;
  restaurant: { lat: number; lng: number };
  dropoff: { lat: number; lng: number };
  riderId: string | null;
  prepMinutes: number;
  acceptedAt: Date | null;
  loadedAt: number;
}

// Tiny per-process cache so a GPS ping does not hit PostgreSQL for every active order.
const ctxCache = new Map<string, OrderCtx>();
const CTX_TTL_MS = 5_000;

async function orderCtx(orderId: string, fresh = false): Promise<OrderCtx | null> {
  const cached = ctxCache.get(orderId);
  if (!fresh && cached && Date.now() - cached.loadedAt < CTX_TTL_MS) return cached;
  const o = await prisma.order.findUnique({
    where: { id: orderId },
    select: {
      status: true,
      deliveryLat: true,
      deliveryLng: true,
      assignedRiderId: true,
      acceptedAt: true,
      restaurant: { select: { lat: true, lng: true, prepMinutes: true } },
    },
  });
  if (!o) {
    ctxCache.delete(orderId);
    return null;
  }
  const ctx: OrderCtx = {
    status: o.status,
    restaurant: { lat: o.restaurant.lat, lng: o.restaurant.lng },
    dropoff: { lat: o.deliveryLat, lng: o.deliveryLng },
    riderId: o.assignedRiderId,
    prepMinutes: o.restaurant.prepMinutes || env.DEFAULT_PREP_MINUTES,
    acceptedAt: o.acceptedAt,
    loadedAt: Date.now(),
  };
  if (ctxCache.size > 10_000) ctxCache.clear();
  ctxCache.set(orderId, ctx);
  return ctx;
}

async function publish(orderId: string, msg: TrackMessage): Promise<void> {
  await redis.publish(trackChannel(orderId), JSON.stringify(msg));
}

export const trackingService = {
  async etaFor(orderId: string, fresh = false): Promise<EtaResult | null> {
    const ctx = await orderCtx(orderId, fresh);
    if (!ctx) return null;
    const fix = ctx.riderId ? await locationStore.getFix(ctx.riderId) : null;
    return computeEta(
      {
        status: ctx.status,
        restaurant: ctx.restaurant,
        dropoff: ctx.dropoff,
        riderFix: fix,
        riderAssigned: ctx.riderId !== null,
        prepMinutes: ctx.prepMinutes,
        acceptedAt: ctx.acceptedAt,
        now: new Date(),
      },
      etaConfig,
    );
  },

  /** Publishes an ETA update when it moved by >= 15s (or always when forced). */
  async publishEta(orderId: string, force = false): Promise<EtaResult | null> {
    const eta = await this.etaFor(orderId, force);
    if (!eta) return null;
    const prev = await redis.get(lastEtaKey(orderId));
    const changed = prev === null || eta.eta_seconds === null || Math.abs(Number(prev) - eta.eta_seconds) >= 15;
    if (force || changed) {
      await redis.set(lastEtaKey(orderId), String(eta.eta_seconds ?? -1), 'EX', 6 * 3600);
      await publish(orderId, { kind: 'eta', order_id: orderId, eta });
    }
    return eta;
  },

  /** After-commit: fan committed order events out to SSE gateways, then refresh the ETA. */
  async onOrderEvents(events: OrderEventMessage[]): Promise<void> {
    const touched = new Set<string>();
    for (const e of events) {
      await publish(e.orderId, { kind: 'order_event', event: e });
      if (e.type === 'order.status_changed' || e.type === 'rider.assigned' || e.type === 'order.placed')
        touched.add(e.orderId);
    }
    for (const orderId of touched) await this.publishEta(orderId, true);
  },

  /**
   * After a GPS ping: publish the rider position to each order the rider is
   * actively carrying. Orders leave the set on DELIVERED/CANCELLED, so live
   * location stops after delivery.
   */
  async onRiderLocation(msg: { riderId: string; lat: number; lng: number; ts: number }): Promise<void> {
    const orders = await locationStore.activeOrders(msg.riderId);
    for (const orderId of orders) {
      const ctx = await orderCtx(orderId);
      if (!ctx || ctx.status === 'DELIVERED' || ctx.status === 'CANCELLED' || ctx.riderId !== msg.riderId) {
        await locationStore.removeActiveOrder(msg.riderId, orderId);
        continue;
      }
      await publish(orderId, {
        kind: 'location',
        order_id: orderId,
        rider_id: msg.riderId,
        lat: msg.lat,
        lng: msg.lng,
        recorded_at: new Date(msg.ts).toISOString(),
      });
      await this.publishEta(orderId);
    }
  },

  invalidate(orderId: string): void {
    ctxCache.delete(orderId);
  },

  async eventsAfter(orderId: string, afterId: bigint, limit = 500): Promise<OrderEventMessage[]> {
    const rows = await prisma.orderEvent.findMany({
      where: { orderId, id: { gt: afterId } },
      orderBy: { id: 'asc' },
      take: limit,
    });
    return rows.map(toMessage);
  },

  async latestEventId(orderId: string): Promise<bigint> {
    const row = await prisma.orderEvent.findFirst({
      where: { orderId },
      orderBy: { id: 'desc' },
      select: { id: true },
    });
    return row?.id ?? 0n;
  },
};

let registered = false;
/** Wires tracking into the after-commit event bus (once per process). */
export function registerTrackingSubscribers(): void {
  if (registered) return;
  registered = true;
  eventBus.orderEvents.subscribe(async (events) => {
    for (const e of events) trackingService.invalidate(e.orderId);
    await trackingService.onOrderEvents(events);
  });
  eventBus.riderLocation.subscribe((msg) =>
    trackingService.onRiderLocation(msg).catch((err: unknown) => logger.warn({ err }, 'location fan-out failed')),
  );
}

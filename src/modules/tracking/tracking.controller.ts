import type { Request, Response } from 'express';
import { env } from '../../config/env';
import { AppError } from '../../common/errors/app-error';
import type { OrderEventMessage } from '../../common/utils/event-bus';
import { requireAuth } from '../../middleware/auth';
import { parse } from '../../middleware/validate';
import { uuidParam } from '../../common/validators/common';
import { sseGateway, type SseClient } from '../../gateways/sse.gateway';
import { ordersRepository } from '../orders/orders.repository';
import { presentOrder } from '../orders/orders.presenter';
import { isTerminal } from '../orders/order-state-machine';
import { locationStore } from '../riders/location.store';
import { trackingService, type TrackMessage } from './tracking.service';

const orderIdParam = uuidParam('order id');

/** Maps persisted order history rows to SSE event names. */
export function sseEventName(e: Pick<OrderEventMessage, 'type' | 'toStatus'>): string {
  if (e.type === 'rider.assigned') return 'rider_assigned';
  if (e.type === 'order.status_changed' && e.toStatus === 'DELIVERED') return 'delivered';
  if (e.type === 'order.status_changed' || e.type === 'order.placed') return 'status';
  if (e.type.startsWith('payment.')) return 'payment';
  if (e.type.startsWith('dispatch.')) return 'dispatch';
  return 'event';
}

function eventData(e: OrderEventMessage) {
  return {
    event_id: e.id,
    order_id: e.orderId,
    type: e.type,
    status: e.toStatus,
    from_status: e.fromStatus,
    payload: e.payload,
    at: e.createdAt,
  };
}

function parseLastEventId(req: Request): bigint | null {
  const raw =
    req.header('Last-Event-ID') ?? (typeof req.query.lastEventId === 'string' ? req.query.lastEventId : undefined);
  if (!raw) return null;
  const m = /^(\d{1,19})/.exec(raw.trim());
  return m ? BigInt(m[1]!) : null;
}

export const trackingController = {
  /**
   * GET /api/orders/:id/track — Server-Sent Events.
   * Events: snapshot, status, payment, dispatch, rider_assigned, location, eta, delivered, end.
   * Persisted events carry `id:` (order_events.id) so EventSource reconnects
   * with Last-Event-ID and receives what it missed; location/eta are ephemeral.
   */
  async track(req: Request, res: Response) {
    const ctx = requireAuth(req);
    const orderId = parse(orderIdParam, req.params.id);
    const order = await ordersRepository.findById(orderId);
    if (!order) throw AppError.notFound('Order not found', 'ORDER_NOT_FOUND');
    const allowed = ctx.role === 'admin' || (ctx.role === 'customer' && order.customerId === ctx.actorId);
    if (!allowed) throw AppError.forbidden('You can only track your own orders', 'FORBIDDEN_OWNERSHIP');

    const lastEventId = parseLastEventId(req);
    const latestId = await trackingService.latestEventId(orderId);
    if (isTerminal(order.status) && lastEventId !== null && lastEventId >= latestId) {
      // Nothing more will ever happen: HTTP 204 tells EventSource to stop reconnecting.
      res.status(204).end();
      return;
    }

    res.status(200);
    res.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
    res.setHeader('Cache-Control', 'no-cache, no-transform');
    res.setHeader('Connection', 'keep-alive');
    res.setHeader('X-Accel-Buffering', 'no');
    res.flushHeaders();
    req.socket.setNoDelay(true);
    req.socket.setKeepAlive(true);

    let closed = false;
    let ready = false;
    let terminal = isTerminal(order.status);
    let lastSent = lastEventId ?? 0n;
    const buffer: string[] = [];

    const write = (chunk: string) => {
      if (!closed) res.write(chunk);
    };
    const send = (event: string, data: unknown, id?: string) => {
      write(`${id ? `id: ${id}\n` : ''}event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
    };
    const sendPersisted = (e: OrderEventMessage) => {
      const id = BigInt(e.id);
      if (id <= lastSent) return; // de-duplicate replay vs live
      lastSent = id;
      send(sseEventName(e), eventData(e), e.id);
      if (e.type === 'order.status_changed' && (e.toStatus === 'DELIVERED' || e.toStatus === 'CANCELLED'))
        terminal = true;
    };

    const timers: { heartbeat?: NodeJS.Timeout } = {};
    const client: SseClient = {
      orderId,
      res,
      onMessage: (raw) => {
        if (!ready) {
          buffer.push(raw);
          return;
        }
        handle(raw);
      },
    };
    const cleanup = () => {
      if (closed) return;
      closed = true;
      if (timers.heartbeat) clearInterval(timers.heartbeat);
      void sseGateway.remove(client);
    };
    const finish = () => {
      send('end', { order_id: orderId, reason: 'order_finished' });
      cleanup();
      res.end();
    };
    const handle = (raw: string) => {
      const msg = JSON.parse(raw) as TrackMessage;
      if (msg.kind === 'order_event') {
        sendPersisted(msg.event);
        if (terminal) {
          void trackingService.etaFor(orderId, true).then((eta) => {
            if (eta) send('eta', { order_id: orderId, ...eta });
            finish();
          });
        }
      } else if (msg.kind === 'location') {
        if (!terminal) send('location', msg);
      } else if (msg.kind === 'eta') {
        if (!terminal || msg.eta.stage === 'delivered') send('eta', { order_id: orderId, ...msg.eta });
      }
    };

    req.on('close', cleanup);
    res.on('error', cleanup);

    // Subscribe first, then read state: nothing published in between is lost
    // (it is buffered and de-duplicated by event id).
    await sseGateway.add(client);
    write(`retry: 3000\n\n`);

    if (lastEventId !== null) {
      for (const e of await trackingService.eventsAfter(orderId, lastEventId)) sendPersisted(e);
    }
    const [fresh, eta] = await Promise.all([ordersRepository.findById(orderId), trackingService.etaFor(orderId, true)]);
    const fix =
      fresh?.assignedRiderId && !isTerminal(fresh.status) ? await locationStore.getFix(fresh.assignedRiderId) : null;
    const snapshotId = (await trackingService.latestEventId(orderId)).toString();
    if (BigInt(snapshotId) > lastSent) lastSent = BigInt(snapshotId);
    send(
      'snapshot',
      {
        order: fresh ? presentOrder(fresh) : presentOrder(order),
        rider_location: fix ? { lat: fix.lat, lng: fix.lng, recorded_at: new Date(fix.ts).toISOString() } : null,
        eta,
      },
      snapshotId,
    );
    terminal = fresh ? isTerminal(fresh.status) : terminal;
    ready = true;
    for (const raw of buffer.splice(0)) handle(raw);
    if (terminal) {
      finish();
      return;
    }

    timers.heartbeat = setInterval(() => {
      write(`: heartbeat ${new Date().toISOString()}\n\n`);
      // Safety net for a lost pub/sub message: catch up from the history table.
      trackingService
        .eventsAfter(orderId, lastSent)
        .then((missed) => {
          for (const e of missed) sendPersisted(e);
          if (terminal) finish();
        })
        .catch(() => undefined);
    }, env.SSE_HEARTBEAT_MS);
  },
};

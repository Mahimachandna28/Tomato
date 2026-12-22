import type { AuthContext } from '../../../src/common/types/auth';
import type { EtaResult } from '../../../src/modules/tracking/eta';
import type { Config } from '../env';
import { AppError } from '../http/errors';
import { iso, parseJson } from '../lib/db';
import { loadPresented } from '../orders/repository';
import { etaFromRow, riderFix, TRACK_ROW_SQL, type TrackRow } from './eta';

interface EventRow {
  id: number;
  order_id: string;
  type: string;
  from_status: string | null;
  to_status: string | null;
  payload: string;
  created_at: number;
}

/** Same mapping as src/modules/tracking/tracking.controller.ts. */
export function sseEventName(e: { type: string; to_status: string | null }): string {
  if (e.type === 'rider.assigned') return 'rider_assigned';
  if (e.type === 'order.status_changed' && e.to_status === 'DELIVERED') return 'delivered';
  if (e.type === 'order.status_changed' || e.type === 'order.placed') return 'status';
  if (e.type.startsWith('payment.')) return 'payment';
  if (e.type.startsWith('dispatch.')) return 'dispatch';
  return 'event';
}

const eventData = (e: EventRow) => ({
  event_id: String(e.id),
  order_id: e.order_id,
  type: e.type,
  status: e.to_status,
  from_status: e.from_status,
  payload: parseJson(e.payload, {}),
  at: iso(e.created_at),
});

const TERMINAL = new Set(['DELIVERED', 'CANCELLED']);

export function parseLastEventId(header: string | undefined, query: string | undefined): number | null {
  const raw = header ?? query;
  if (!raw) return null;
  const m = /^(\d{1,15})/.exec(raw.trim());
  return m ? Number(m[1]) : null;
}

/**
 * GET /api/orders/:id/track as Server-Sent Events, built for Workers:
 *
 * - Every persisted event carries `id:` (order_events.id), so EventSource
 *   reconnects with Last-Event-ID and receives exactly what it missed.
 * - The stream polls D1 every SSE_POLL_MS (default 2 s) for new history rows
 *   and for the rider's latest fix (location + eta events), and sends a
 *   heartbeat comment every SSE_HEARTBEAT_MS.
 * - Each response lasts SSE_STREAM_SECONDS (default 25 s) and then ends with
 *   `retry: 1000`; the browser reconnects at once with Last-Event-ID. Bounded
 *   streams keep every invocation inside the Workers Free CPU budget and
 *   survive deploys and evictions.
 * - Terminal orders: after the final events an `end` event is sent; a
 *   reconnect with nothing new gets 204, which stops EventSource for good.
 */
export async function trackOrder(
  db: D1Database,
  conf: Config,
  ctx: AuthContext,
  orderId: string,
  lastEventHeader: string | undefined,
  lastEventQuery: string | undefined,
  signal: AbortSignal,
  waitUntil: (p: Promise<unknown>) => void,
): Promise<Response> {
  const head = await db.batch([
    db.prepare(TRACK_ROW_SQL).bind(orderId),
    db.prepare('SELECT COALESCE(MAX(id), 0) AS id FROM order_events WHERE order_id = ?').bind(orderId),
  ]);
  const row = (head[0]!.results as TrackRow[])[0];
  if (!row) throw AppError.notFound('Order not found', 'ORDER_NOT_FOUND');
  const allowed = ctx.role === 'admin' || (ctx.role === 'customer' && row.customer_id === ctx.actorId);
  if (!allowed) throw AppError.forbidden('You can only track your own orders', 'FORBIDDEN_OWNERSHIP');

  const latestId = ((head[1]!.results as { id: number }[])[0]?.id ?? 0) as number;
  const lastEventId = parseLastEventId(lastEventHeader, lastEventQuery);
  if (TERMINAL.has(row.status) && lastEventId !== null && lastEventId >= latestId) {
    return new Response(null, { status: 204 });
  }

  const { readable, writable } = new TransformStream<Uint8Array, Uint8Array>();
  const writer = writable.getWriter();
  const enc = new TextEncoder();
  let closed = false;
  const write = async (chunk: string) => {
    if (closed) return;
    try {
      await writer.write(enc.encode(chunk));
    } catch {
      closed = true;
    }
  };
  const send = (event: string, data: unknown, id?: string) =>
    write(`${id ? `id: ${id}\n` : ''}event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);

  const pump = async () => {
    let lastSent = lastEventId ?? 0;
    let terminal = TERMINAL.has(row.status);
    let lastFixTs: number | null = null;
    let lastEtaSeconds: number | null | undefined;
    let lastStage: string | undefined;

    const sendEvents = async (events: EventRow[]) => {
      for (const e of events) {
        if (e.id <= lastSent) continue;
        lastSent = e.id;
        await send(sseEventName(e), eventData(e), String(e.id));
        if (e.type === 'order.status_changed' && (e.to_status === 'DELIVERED' || e.to_status === 'CANCELLED'))
          terminal = true;
      }
    };
    const sendEta = async (eta: EtaResult, force = false) => {
      const moved =
        lastEtaSeconds === undefined ||
        eta.eta_seconds === null ||
        lastEtaSeconds === null ||
        Math.abs(lastEtaSeconds - eta.eta_seconds) >= 15;
      if (force || moved || eta.stage !== lastStage) {
        lastEtaSeconds = eta.eta_seconds;
        lastStage = eta.stage;
        await send('eta', { order_id: orderId, ...eta });
      }
    };

    try {
      await write('retry: 1000\n\n');
      if (lastEventId !== null) {
        const missed = await db
          .prepare('SELECT * FROM order_events WHERE order_id = ? AND id > ? ORDER BY id LIMIT 500')
          .bind(orderId, lastEventId)
          .all<EventRow>();
        await sendEvents(missed.results);
      }
      const order = await loadPresented(db, orderId);
      const fix = !terminal ? riderFix(row) : null;
      const eta = etaFromRow(row, conf);
      lastEtaSeconds = eta.eta_seconds;
      lastStage = eta.stage;
      lastFixTs = fix?.ts ?? null;
      if (latestId > lastSent) lastSent = latestId;
      await send(
        'snapshot',
        {
          order,
          rider_location: fix ? { lat: fix.lat, lng: fix.lng, recorded_at: iso(fix.ts) } : null,
          eta,
        },
        String(lastSent),
      );
      if (terminal) {
        await send('end', { order_id: orderId, reason: 'order_finished' });
        return;
      }

      const deadline = Date.now() + conf.sseStreamSeconds * 1000;
      let nextHeartbeat = Date.now() + conf.sseHeartbeatMs;
      while (!closed && !signal.aborted && Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, conf.ssePollMs));
        if (closed || signal.aborted) break;
        const [evs, cur] = await db.batch([
          db
            .prepare('SELECT * FROM order_events WHERE order_id = ? AND id > ? ORDER BY id LIMIT 200')
            .bind(orderId, lastSent),
          db.prepare(TRACK_ROW_SQL).bind(orderId),
        ]);
        await sendEvents(evs!.results as EventRow[]);
        const now = (cur!.results as TrackRow[])[0];
        if (terminal) {
          if (now) await sendEta(etaFromRow(now, conf), true);
          await send('end', { order_id: orderId, reason: 'order_finished' });
          return;
        }
        if (now) {
          const f = riderFix(now);
          if (f && f.ts !== lastFixTs) {
            lastFixTs = f.ts;
            await send('location', {
              kind: 'location',
              order_id: orderId,
              rider_id: now.assigned_rider_id,
              lat: f.lat,
              lng: f.lng,
              recorded_at: iso(f.ts),
            });
          }
          await sendEta(etaFromRow(now, conf));
        }
        if (Date.now() >= nextHeartbeat) {
          nextHeartbeat = Date.now() + conf.sseHeartbeatMs;
          await write(`: heartbeat ${new Date().toISOString()}\n\n`);
        }
      }
      // Bounded stream: tell the client to reconnect right away (with Last-Event-ID).
      await send('reconnect', { order_id: orderId, after_ms: 1000 });
    } catch {
      // Client went away or D1 failed: EventSource reconnects with Last-Event-ID.
    } finally {
      closed = true;
      await writer.close().catch(() => undefined);
    }
  };
  waitUntil(pump());

  return new Response(readable, {
    status: 200,
    headers: {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache, no-transform',
      Connection: 'keep-alive',
      'X-Accel-Buffering': 'no',
    },
  });
}

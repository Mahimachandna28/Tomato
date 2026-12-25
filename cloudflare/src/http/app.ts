import { Hono } from 'hono';
import { cors } from 'hono/cors';
import type { MiddlewareHandler } from 'hono';
import { uuidParam } from '../../../src/common/validators/common';
import { LoginSchema, RegisterSchema } from '../../../src/modules/auth/auth.schemas';
import { CreateActorsSchema } from '../../../src/modules/eval/eval.schemas';
import {
  CreateOrderSchema,
  ListOrdersQuery,
  normalizeCreateOrderBody,
  UpdateStatusSchema,
} from '../../../src/modules/orders/orders.schemas';
import { WebhookEventSchema } from '../../../src/modules/payments/payments.schemas';
import { LocationPingSchema, NearbyQuery, RejectOfferSchema } from '../../../src/modules/riders/riders.schemas';
import { AskSchema, DelaysQuery } from '../../../src/modules/support/support.schemas';
import { authService } from '../auth/service';
import { coordinator } from '../dispatch/coordinator';
import { DOCS_CSP, DOCS_HTML, spec } from '../docs/docs';
import { actorRealm } from '../eval/realm';
import { createEvalActors, simulatePaymentSucceeded } from '../eval/service';
import { log } from '../lib/log';
import { ordersService, readOptionalIdempotencyKey } from '../orders/service';
import { verifySignature } from '../payments/signature';
import { ridersService } from '../riders/service';
import { askSupport, delayReport } from '../support/service';
import { etaFor } from '../tracking/eta';
import { trackOrder } from '../tracking/sse';
import {
  assertSelf,
  authenticate,
  authenticateHeaderOrQuery,
  authorize,
  cfg,
  jsonBody,
  requireSecrets,
  type AppEnv,
} from './context';
import { AppError, errorBody, parse, unwrap } from './errors';
import { serveStatic } from './static';
import { registerOAuth } from './oauth-routes';
import { registerStorefront } from './storefront';
import { orderCreateRateLimit, POLICIES, rateLimit, strictRateLimit } from './rate-limit';

const orderId = uuidParam('order id');
const riderId = uuidParam('rider id');
const offerId = uuidParam('offer id');

const WEBHOOK_REASON = {
  SIGNATURE_MISSING: 'X-Signature header is required',
  SIGNATURE_MALFORMED: 'X-Signature header is malformed; expected t=<unix seconds>,v1=<hex>',
  TIMESTAMP_OUT_OF_TOLERANCE: 'Signature timestamp is outside the allowed tolerance',
  INVALID_SIGNATURE: 'Signature verification failed',
} as const;

export function createApp() {
  const app = new Hono<AppEnv>();

  app.use('*', async (c, next) => {
    await next();
    c.header('X-Content-Type-Options', 'nosniff');
    // Web pages send only their origin (Razorpay Checkout identifies the merchant
    // site by it); API responses and docs send no referrer at all.
    if (!c.res.headers.has('Referrer-Policy')) c.header('Referrer-Policy', 'no-referrer');
    if (!c.res.headers.has('Content-Security-Policy')) {
      c.header('Content-Security-Policy', "default-src 'none'; frame-ancestors 'none'");
    }
  });

  app.use('/api/*', async (c, next) => {
    const origins = cfg(c).corsOrigins;
    const list =
      origins === '*'
        ? '*'
        : origins
            .split(',')
            .map((s) => s.trim())
            .filter(Boolean);
    return cors({
      origin: list,
      allowMethods: ['GET', 'POST', 'OPTIONS'],
      allowHeaders: ['Authorization', 'Content-Type', 'Idempotency-Key', 'X-Signature', 'X-Eval-Key', 'Last-Event-ID'],
      exposeHeaders: ['Idempotent-Replayed'],
      maxAge: 600,
    })(c, next);
  });

  // ------------------------------------------------------------- health / docs
  app.get('/health', (c) => c.json({ status: 'ok', service: 'tomato-live-api', runtime: 'cloudflare-workers' }));

  app.get('/ready', async (c) => {
    const checks: Record<string, 'ok' | 'fail'> = {};
    const latency: Record<string, number> = {};
    await Promise.all([
      (async () => {
        const t = Date.now();
        await c.env.DB.prepare('SELECT 1 AS ok').first();
        latency.worker_d1_ms = Date.now() - t;
      })()
        .then(() => (checks.d1 = 'ok'))
        .catch(() => (checks.d1 = 'fail')),
      coordinator(c.env)
        .probe()
        .then((ms) => {
          latency.coordinator_d1_ms = ms;
          checks.coordinator = 'ok';
        })
        .catch(() => (checks.coordinator = 'fail')),
    ]);
    const conf = cfg(c);
    checks.secrets = conf.jwtSecret && conf.jwtSecret.length >= 32 && conf.webhookSecret ? 'ok' : 'fail';
    const ok = Object.values(checks).every((v) => v === 'ok');
    // latency: one D1 round trip from this Worker and from the dispatch coordinator.
    return c.json({ status: ok ? 'ok' : 'degraded', checks, latency }, ok ? 200 : 503);
  });

  app.get('/metrics', async (c) => {
    const [orders, riders, offers] = await c.env.DB.batch([
      c.env.DB.prepare('SELECT status, count(*) AS n FROM orders GROUP BY status'),
      c.env.DB.prepare(
        `SELECT count(*) AS online, COALESCE(sum(active_count), 0) AS used, COALESCE(sum(capacity), 0) AS total FROM riders
          WHERE status = 'ONLINE' AND last_seen_at >= CAST(unixepoch('subsec') * 1000 AS INTEGER) - ?`,
      ).bind(cfg(c).riderOfflineAfterSeconds * 1000),
      c.env.DB.prepare('SELECT status, count(*) AS n FROM delivery_offers GROUP BY status'),
    ]);
    const lines: string[] = [
      '# HELP tomato_orders Orders by status (D1).',
      '# TYPE tomato_orders gauge',
      ...(orders!.results as { status: string; n: number }[]).map((r) => `tomato_orders{status="${r.status}"} ${r.n}`),
      '# HELP tomato_offers Delivery offers by status (D1).',
      '# TYPE tomato_offers gauge',
      ...(offers!.results as { status: string; n: number }[]).map((r) => `tomato_offers{status="${r.status}"} ${r.n}`),
    ];
    const rr = (riders!.results as { online: number; used: number; total: number }[])[0] ?? {
      online: 0,
      used: 0,
      total: 0,
    };
    lines.push(
      '# HELP tomato_riders_online Riders seen within the offline window.',
      '# TYPE tomato_riders_online gauge',
      `tomato_riders_online ${rr.online}`,
      '# HELP tomato_rider_capacity_utilization Reserved slots / capacity of online riders.',
      '# TYPE tomato_rider_capacity_utilization gauge',
      `tomato_rider_capacity_utilization ${rr.total ? rr.used / rr.total : 0}`,
    );
    return c.text(lines.join('\n') + '\n', 200, { 'Content-Type': 'text/plain; version=0.0.4' });
  });

  app.get('/openapi.json', (c) => c.json(spec()));
  app.get('/docs', (c) => c.html(DOCS_HTML, 200, { 'Content-Security-Policy': DOCS_CSP }));
  app.get('/docs/', (c) => c.html(DOCS_HTML, 200, { 'Content-Security-Policy': DOCS_CSP }));

  // ---------------------------------------------------------------------- auth
  app.post('/api/auth/register', rateLimit(POLICIES.auth), async (c) => {
    const input = parse(RegisterSchema, await jsonBody(c));
    return c.json(await authService.register(c.env.DB, cfg(c), requireSecrets(cfg(c)).jwtSecret, input), 201);
  });
  app.post('/api/auth/login', rateLimit(POLICIES.auth), async (c) => {
    const input = parse(LoginSchema, await jsonBody(c));
    return c.json(await authService.login(c.env.DB, cfg(c), requireSecrets(cfg(c)).jwtSecret, input));
  });
  app.get('/api/auth/me', authenticate, async (c) => c.json({ user: await authService.me(c.env.DB, c.get('auth')) }));

  // -------------------------------------------------------------------- orders
  app.post('/api/orders', authenticate, authorize('customer'), orderCreateRateLimit(), async (c) => {
    const key = readOptionalIdempotencyKey(c.req.header('Idempotency-Key'));
    const input = parse(CreateOrderSchema, normalizeCreateOrderBody(await jsonBody(c)));
    const { order, replayed, statusCode } = await ordersService.create(c.env.DB, cfg(c), c.get('auth'), input, key);
    if (replayed) c.header('Idempotent-Replayed', 'true');
    return c.json(order, statusCode as 201);
  });
  app.get('/api/orders', authenticate, async (c) => {
    const q = parse(ListOrdersQuery, c.req.query());
    return c.json({ orders: await ordersService.list(c.env.DB, c.get('auth'), q) });
  });
  app.get('/api/orders/:id/track', authenticateHeaderOrQuery, async (c) => {
    const id = parse(orderId, c.req.param('id'));
    return trackOrder(
      c.env.DB,
      cfg(c),
      c.get('auth'),
      id,
      c.req.header('Last-Event-ID'),
      c.req.query('lastEventId'),
      c.req.raw.signal,
      (p) => c.executionCtx.waitUntil(p),
    );
  });
  app.get('/api/orders/:id/eta', authenticate, async (c) => {
    const id = parse(orderId, c.req.param('id'));
    await ordersService.get(c.env.DB, c.get('auth'), id); // ownership check
    return c.json({ order_id: id, ...(await etaFor(c.env.DB, cfg(c), id)) });
  });
  app.get('/api/orders/:id', authenticate, async (c) => {
    const id = parse(orderId, c.req.param('id'));
    return c.json(await ordersService.get(c.env.DB, c.get('auth'), id));
  });
  app.post('/api/orders/:id/status', authenticate, async (c) => {
    const id = parse(orderId, c.req.param('id'));
    const input = parse(UpdateStatusSchema, await jsonBody(c));
    const { order } = unwrap(await coordinator(c.env).transition(c.get('auth'), id, input));
    return c.json(order);
  });

  // -------------------------------------------------------------------- riders
  app.get('/api/riders/nearby', authenticate, authorize('admin'), async (c) => {
    const q = parse(NearbyQuery, c.req.query());
    return c.json({ riders: await ridersService.nearby(c.env.DB, cfg(c), q.lat, q.lng, q.radius_km, q.limit) });
  });
  app.post('/api/riders/:id/location', authenticate, authorize('rider'), rateLimit(POLICIES.location), async (c) => {
    const id = parse(riderId, c.req.param('id'));
    const ping = parse(LocationPingSchema, await jsonBody(c));
    return c.json(await ridersService.recordLocation(c.env.DB, c.get('auth'), id, ping));
  });
  app.get('/api/riders/:id/offers', authenticate, authorize('rider', 'admin'), async (c) => {
    const id = parse(riderId, c.req.param('id'));
    return c.json(await ridersService.listOffers(c.env.DB, c.get('auth'), id));
  });
  app.post('/api/riders/:id/offers/:offerId/accept', authenticate, authorize('rider'), async (c) => {
    const rid = parse(riderId, c.req.param('id'));
    const oid = parse(offerId, c.req.param('offerId'));
    return c.json(unwrap(await coordinator(c.env).accept(c.get('auth'), rid, oid)));
  });
  app.post('/api/riders/:id/offers/:offerId/reject', authenticate, authorize('rider'), async (c) => {
    const rid = parse(riderId, c.req.param('id'));
    const oid = parse(offerId, c.req.param('offerId'));
    const body = parse(RejectOfferSchema, (await jsonBody(c)) ?? {});
    return c.json(unwrap(await coordinator(c.env).reject(c.get('auth'), rid, oid, body.reason)));
  });
  app.get('/api/riders/:id', authenticate, authorize('rider', 'admin'), async (c) => {
    const id = parse(riderId, c.req.param('id'));
    assertSelf(c.get('auth'), 'rider', id);
    return c.json(await ridersService.getProfile(c.env.DB, cfg(c), id));
  });

  // --------------------------------------------------------------- restaurants
  app.get('/api/restaurants', authenticate, async (c) => {
    // Admins see every restaurant; everyone else only their own realm (evaluator or real).
    const realm = await actorRealm(c.env.DB, c.get('auth'));
    const rows = (
      await c.env.DB.prepare(
        `SELECT id, name, address, lat, lng, prep_minutes, is_open FROM restaurants
          WHERE ?1 IS NULL OR is_eval = ?1 ORDER BY is_open DESC, name LIMIT 200`,
      )
        .bind(realm)
        .all<{
          id: string;
          name: string;
          address: string | null;
          lat: number;
          lng: number;
          prep_minutes: number;
          is_open: number;
        }>()
    ).results;
    return c.json({ restaurants: rows.map((r) => ({ ...r, is_open: r.is_open === 1 })) });
  });

  // ------------------------------------------------------------------- support
  app.post('/api/support/ask', authenticate, authorize('customer', 'admin'), rateLimit(POLICIES.support), async (c) => {
    const input = parse(AskSchema, await jsonBody(c));
    return c.json(await askSupport(c.env.DB, cfg(c), c.get('auth'), input));
  });
  app.get('/api/support/delays', authenticate, authorize('admin'), async (c) => {
    const q = parse(DelaysQuery, c.req.query());
    return c.json(await delayReport(c.env.DB, cfg(c), q));
  });

  // ------------------------------------------------------------------ payments
  app.post('/api/payments/webhook', rateLimit(POLICIES.webhook), async (c) => {
    const conf = cfg(c);
    const { webhookSecret } = requireSecrets(conf);
    const raw = new Uint8Array(await c.req.arrayBuffer());
    if (raw.length > 64 * 1024) throw new AppError(413, 'PAYLOAD_TOO_LARGE', 'Request body too large');
    const verified = await verifySignature({
      header: c.req.header('X-Signature'),
      rawBody: raw,
      secret: webhookSecret,
      toleranceSeconds: conf.webhookToleranceSeconds,
    });
    if (!verified.ok) {
      log('warn', 'payment webhook rejected', { reason: verified.reason });
      throw AppError.unauthorized(WEBHOOK_REASON[verified.reason], verified.reason);
    }
    let body: unknown;
    try {
      body = JSON.parse(new TextDecoder().decode(raw));
    } catch {
      throw AppError.badRequest('Webhook body must be valid JSON', 'INVALID_JSON');
    }
    const event = parse(WebhookEventSchema, body);
    const outcome = unwrap(await coordinator(c.env).applyPayment(event, verified.timestamp));
    switch (outcome.kind) {
      case 'processed':
        return c.json({
          received: true,
          event_id: event.id,
          status: 'processed',
          order_id: outcome.orderId,
          payment_status: outcome.paymentStatus,
          order_status: outcome.orderStatus,
        });
      case 'ignored':
        return c.json({
          received: true,
          event_id: event.id,
          status: 'ignored',
          reason: outcome.reason,
          order_id: outcome.orderId,
        });
      case 'duplicate':
        throw AppError.conflict(`Event ${event.id} has already been received`, 'DUPLICATE_EVENT');
      case 'order_not_found':
        throw AppError.notFound(`Order ${event.data.order_id} not found`, 'ORDER_NOT_FOUND');
      case 'amount_mismatch':
        throw AppError.unprocessable('Payment amount does not match the order total', 'AMOUNT_MISMATCH', {
          expected: outcome.expected,
          received: outcome.received,
        });
    }
  });

  // ---------------------------------------------------------- evaluation hooks
  const evalGate: MiddlewareHandler<AppEnv> = async (c, next) => {
    const conf = cfg(c);
    if (!conf.evalMode)
      return c.json(errorBody('ROUTE_NOT_FOUND', `Route ${c.req.method} ${c.req.path} not found`), 404);
    if (conf.evalApiKey) {
      const given = new TextEncoder().encode(c.req.header('x-eval-key') ?? '');
      const expected = new TextEncoder().encode(conf.evalApiKey);
      let diff = given.length ^ expected.length;
      for (let i = 0; i < Math.min(given.length, expected.length); i++) diff |= given[i]! ^ expected[i]!;
      if (diff !== 0) throw AppError.unauthorized('Missing or invalid X-Eval-Key', 'EVAL_KEY_INVALID');
    }
    await next();
  };
  app.use('/api/eval/*', evalGate);
  app.post('/api/eval/actors', strictRateLimit(POLICIES.evalActors), async (c) => {
    const input = parse(CreateActorsSchema, (await jsonBody(c)) ?? {});
    return c.json(await createEvalActors(c.env.DB, cfg(c), requireSecrets(cfg(c)).jwtSecret, input), 201);
  });
  app.post('/api/eval/payments/:orderId/succeed', authenticate, authorize('customer', 'admin'), async (c) => {
    const id = parse(uuidParam('order id'), c.req.param('orderId'));
    const conf = cfg(c);
    return c.json(await simulatePaymentSucceeded(c.env, conf, requireSecrets(conf).webhookSecret, c.get('auth'), id));
  });

  // ---------------------------------------------------- storefront (TOMATO web app)
  registerStorefront(app);
  registerOAuth(app);

  // -------------------------------------------------------------------- errors
  app.notFound(async (c) => {
    if (!c.req.path.startsWith('/api/')) {
      if (c.env.ASSETS) return c.env.ASSETS.fetch(c.req.raw);
      const res = serveStatic(c.req.raw);
      if (res) return res;
    }
    return c.json(errorBody('ROUTE_NOT_FOUND', `Route ${c.req.method} ${c.req.path} not found`), 404);
  });
  app.onError((err, c) => {
    if (err instanceof AppError || (err as { name?: string }).name === 'AppError') {
      const e = err as AppError;
      if (e.statusCode >= 500) log('error', e.message, { code: e.code, path: c.req.path });
      return c.json(errorBody(e.code, e.message, e.details), e.statusCode as 400);
    }
    log('error', 'unhandled error', {
      path: c.req.path,
      method: c.req.method,
      err: err instanceof Error ? (err.stack ?? err.message) : String(err),
    });
    return c.json(errorBody('INTERNAL_ERROR', 'An unexpected error occurred'), 500);
  });

  return app;
}

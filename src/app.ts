import path from 'node:path';
import express, { type Express } from 'express';
import helmet from 'helmet';
import swaggerUi from 'swagger-ui-express';
import { openApiSpec } from './docs/openapi';
import cors from 'cors';
import { env } from './config/env';
import { httpLogger } from './middleware/http-logger';
import { POLICIES, rateLimit } from './middleware/rate-limit';
import { errorHandler, notFoundHandler } from './common/errors/error-handler';
import { healthRouter } from './modules/health/health.routes';
import { createApiRouter } from './routes';
import { paymentsWebhookRouter } from './modules/payments/payments.routes';
import { eventBus } from './common/utils/event-bus';
import { kickOutboxRelay } from './queues/outbox-relay';
import { registerTrackingSubscribers } from './modules/tracking/tracking.service';

let subscribersRegistered = false;
/** After-commit subscribers for the API process (registered once per process). */
function registerApiSubscribers(): void {
  if (subscribersRegistered) return;
  subscribersRegistered = true;
  // Publish outbox rows immediately after commit; the worker poll loop is the safety net.
  eventBus.outboxWritten.subscribe(() => kickOutboxRelay());
  // Fan committed order events and rider pings out to SSE gateways via Redis.
  registerTrackingSubscribers();
}

export function createApp(): Express {
  registerApiSubscribers();
  const app = express();
  app.disable('x-powered-by');
  if (env.TRUST_PROXY) app.set('trust proxy', 1);

  app.use(httpLogger);
  // API docs: Swagger UI needs inline styles and its own bundled scripts.
  app.get('/openapi.json', (_req, res) => {
    res.json(openApiSpec);
  });
  app.use(
    '/docs',
    helmet({
      contentSecurityPolicy: {
        directives: {
          defaultSrc: ["'self'"],
          scriptSrc: ["'self'"],
          styleSrc: ["'self'", "'unsafe-inline'"],
          imgSrc: ["'self'", 'data:'],
          connectSrc: ["'self'"],
        },
      },
    }),
    swaggerUi.serve,
    swaggerUi.setup(openApiSpec as unknown as swaggerUi.JsonObject, { customSiteTitle: 'Tomato Live API' }),
  );
  // Web app (static, no build step): served from web/ with a strict self-only CSP.
  const webDir = path.resolve(__dirname, '..', 'web');
  const webHelmet = helmet({
    contentSecurityPolicy: {
      useDefaults: false,
      directives: {
        defaultSrc: ["'self'"],
        scriptSrc: ["'self'"],
        styleSrc: ["'self'"],
        imgSrc: ["'self'", 'data:', 'https://images.pexels.com'],
        connectSrc: ["'self'"],
        fontSrc: ["'self'"],
        objectSrc: ["'none'"],
        baseUri: ["'self'"],
        frameAncestors: ["'none'"],
      },
    },
  });
  app.get(['/', '/index.html'], webHelmet, (_req, res) => {
    res.setHeader('Cache-Control', 'no-cache');
    res.sendFile(path.join(webDir, 'index.html'));
  });
  app.use('/assets', webHelmet, express.static(path.join(webDir, 'assets'), { fallthrough: true, maxAge: 0 }));

  app.use(helmet());
  app.use(
    cors({
      origin: env.CORS_ORIGINS === '*' ? true : env.CORS_ORIGINS.split(',').map((s) => s.trim()),
      exposedHeaders: ['X-Request-Id', 'Idempotent-Replayed', 'RateLimit-Limit', 'RateLimit-Remaining', 'Retry-After'],
    }),
  );

  // Raw-body route first: signature verification needs the exact bytes.
  app.use(paymentsWebhookRouter);
  app.use(express.json({ limit: '100kb' }));

  app.use(healthRouter);
  app.use('/api', rateLimit(POLICIES.general), createApiRouter());

  app.use(notFoundHandler);
  app.use(errorHandler);
  return app;
}

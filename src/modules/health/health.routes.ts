import { Router } from 'express';
import { prisma } from '../../database/prisma';
import { redis } from '../../database/redis';
import { asyncHandler } from '../../common/utils/async-handler';
import { registry } from '../../common/utils/metrics';

export const healthRouter = Router();

/** Liveness: the process is up. */
healthRouter.get('/health', (_req, res) => {
  res.json({ status: 'ok', service: 'tomato-live-api', uptime_s: Math.round(process.uptime()) });
});

/** Readiness: dependencies reachable. */
healthRouter.get(
  '/ready',
  asyncHandler(async (_req, res) => {
    const checks: Record<string, 'ok' | 'fail'> = {};
    await Promise.all([
      prisma.$queryRaw`SELECT 1`.then(() => (checks.postgres = 'ok')).catch(() => (checks.postgres = 'fail')),
      redis
        .ping()
        .then(() => (checks.redis = 'ok'))
        .catch(() => (checks.redis = 'fail')),
    ]);
    const ok = Object.values(checks).every((v) => v === 'ok');
    res.status(ok ? 200 : 503).json({ status: ok ? 'ok' : 'degraded', checks });
  }),
);

/** Prometheus metrics. */
healthRouter.get(
  '/metrics',
  asyncHandler(async (_req, res) => {
    res.setHeader('Content-Type', registry.contentType);
    res.send(await registry.metrics());
  }),
);

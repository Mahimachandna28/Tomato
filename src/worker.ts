process.env.TOMATO_PROCESS ??= 'worker';

import http from 'node:http';
import { env } from './config/env';
import { logger } from './config/logger';
import { prisma } from './database/prisma';
import { closeRedisClients, redis } from './database/redis';
import { registry } from './common/utils/metrics';
import { registerShutdown } from './common/utils/shutdown';
import { closeQueues } from './queues/queues';
import { startWorkers } from './workers';

/**
 * Background worker process: dispatch, offer expiry, maintenance sweeps and
 * the outbox relay. Runs separately from the API (docker-compose `worker`).
 */
async function main(): Promise<void> {
  const running = await startWorkers();

  const health = http.createServer((req, res) => {
    if (req.url === '/health') {
      Promise.all([prisma.$queryRaw`SELECT 1`, redis.ping()])
        .then(() => {
          const ok = running.workers.every((w) => w.isRunning());
          res.writeHead(ok ? 200 : 503, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ status: ok ? 'ok' : 'degraded', workers: running.workers.map((w) => w.name) }));
        })
        .catch(() => {
          res.writeHead(503, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ status: 'degraded' }));
        });
      return;
    }
    if (req.url === '/metrics') {
      registry
        .metrics()
        .then((body) => {
          res.writeHead(200, { 'content-type': registry.contentType });
          res.end(body);
        })
        .catch(() => res.writeHead(500).end());
      return;
    }
    res.writeHead(404).end();
  });
  health.listen(env.WORKER_HEALTH_PORT);
  logger.info(
    { port: env.WORKER_HEALTH_PORT, workers: running.workers.map((w) => w.name) },
    'Tomato Live worker started',
  );

  registerShutdown('worker', [
    () => running.close(),
    () => new Promise<void>((resolve) => health.close(() => resolve())),
    () => closeQueues(),
    () => closeRedisClients(),
    () => prisma.$disconnect(),
  ]);
}

main().catch((err: unknown) => {
  logger.fatal({ err }, 'worker failed to start');
  process.exit(1);
});

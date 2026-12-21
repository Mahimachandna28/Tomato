import http from 'node:http';
import { env } from './config/env';
import { logger } from './config/logger';
import { createApp } from './app';
import { prisma } from './database/prisma';
import { closeRedisClients } from './database/redis';
import { registerShutdown } from './common/utils/shutdown';
import { closeQueues } from './queues/queues';
import { sseGateway } from './gateways/sse.gateway';

async function main(): Promise<void> {
  const app = createApp();
  const server = http.createServer(app);
  // SSE streams are long-lived; keep sockets alive and let shutdown close them.
  server.keepAliveTimeout = 65_000;
  server.headersTimeout = 66_000;

  await new Promise<void>((resolve) => server.listen(env.PORT, resolve));
  logger.info({ port: env.PORT, evalMode: env.EVAL_MODE }, 'Tomato Live API listening');

  registerShutdown('api', [
    () => sseGateway.closeAll(),
    () =>
      new Promise<void>((resolve) => {
        server.close(() => resolve());
        server.closeIdleConnections();
        setTimeout(() => server.closeAllConnections(), 5_000).unref();
      }),
    () => closeQueues(),
    () => closeRedisClients(),
    () => prisma.$disconnect(),
  ]);
}

main().catch((err: unknown) => {
  logger.fatal({ err }, 'API failed to start');
  process.exit(1);
});

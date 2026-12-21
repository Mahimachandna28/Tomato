import Redis, { type RedisOptions } from 'ioredis';
import { env } from '../config/env';
import { logger } from '../config/logger';

const clients: Redis[] = [];

/** Creates a tracked Redis connection (closed on shutdown). */
export function createRedis(name: string, options: RedisOptions = {}): Redis {
  const client = new Redis(env.REDIS_URL, { lazyConnect: false, connectionName: `tomato:${name}`, ...options });
  client.on('error', (err) => logger.warn({ err: err.message, redis: name }, 'redis connection error'));
  clients.push(client);
  return client;
}

/** General-purpose command connection. */
export const redis = createRedis('main', { maxRetriesPerRequest: 3 });

/** BullMQ requires maxRetriesPerRequest=null on its connections. */
export function createBullConnection(name: string): Redis {
  return createRedis(`bull:${name}`, { maxRetriesPerRequest: null, enableReadyCheck: false });
}

export async function closeRedisClients(): Promise<void> {
  await Promise.allSettled(
    clients.map(async (c) => {
      if (c.status === 'end') return;
      try {
        await c.quit();
      } catch {
        c.disconnect();
      }
    }),
  );
}

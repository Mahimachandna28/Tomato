import type { Response } from 'express';
import type Redis from 'ioredis';
import { logger } from '../config/logger';
import { metrics } from '../common/utils/metrics';
import { createRedis } from '../database/redis';

export interface SseClient {
  orderId: string;
  res: Response;
  onMessage: (raw: string) => void;
}

/**
 * One Redis subscriber connection per API process, multiplexed over all open
 * SSE streams. Channels are reference-counted: SUBSCRIBE on the first viewer
 * of an order, UNSUBSCRIBE when the last one disconnects.
 */
class SseGateway {
  private sub: Redis | null = null;
  private readonly clients = new Map<string, Set<SseClient>>();

  private subscriber(): Redis {
    if (!this.sub) {
      this.sub = createRedis('sse-subscriber', { maxRetriesPerRequest: null });
      this.sub.on('message', (channel: string, message: string) => {
        const orderId = channel.slice('tl:track:'.length);
        const set = this.clients.get(orderId);
        if (!set) return;
        for (const c of set) {
          try {
            c.onMessage(message);
          } catch (err) {
            logger.warn({ err, orderId }, 'sse delivery failed');
          }
        }
      });
    }
    return this.sub;
  }

  async add(client: SseClient): Promise<void> {
    let set = this.clients.get(client.orderId);
    if (!set) {
      set = new Set();
      this.clients.set(client.orderId, set);
      await this.subscriber().subscribe(`tl:track:${client.orderId}`);
    }
    set.add(client);
    metrics.sseConnections.inc();
  }

  async remove(client: SseClient): Promise<void> {
    const set = this.clients.get(client.orderId);
    if (!set || !set.delete(client)) return;
    metrics.sseConnections.dec();
    if (set.size === 0) {
      this.clients.delete(client.orderId);
      await this.subscriber()
        .unsubscribe(`tl:track:${client.orderId}`)
        .catch(() => undefined);
    }
  }

  connectionCount(): number {
    let n = 0;
    for (const s of this.clients.values()) n += s.size;
    return n;
  }

  /** Graceful shutdown: tell clients to reconnect elsewhere and close streams. */
  async closeAll(): Promise<void> {
    for (const set of this.clients.values()) {
      for (const c of set) {
        try {
          c.res.write('event: shutdown\ndata: {"reconnect":true}\n\n');
          c.res.end();
        } catch {
          // already closed
        }
      }
    }
    this.clients.clear();
  }
}

export const sseGateway = new SseGateway();

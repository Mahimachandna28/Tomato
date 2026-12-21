import { logger } from '../../config/logger';

/**
 * In-process after-commit hooks. Services emit only AFTER their database
 * transaction commits, so subscribers (SSE publisher, outbox nudge, metrics)
 * never observe uncommitted state. Durable delivery is guaranteed separately
 * by the order_events table (SSE replay) and outbox_events table (queue work).
 */
export interface OrderEventMessage {
  id: string; // order_events.id (BIGSERIAL as string)
  orderId: string;
  type: string;
  fromStatus: string | null;
  toStatus: string | null;
  payload: Record<string, unknown>;
  createdAt: string;
}

type Handler<T> = (payload: T) => void | Promise<void>;

class Topic<T> {
  private handlers: Handler<T>[] = [];
  subscribe(h: Handler<T>): () => void {
    this.handlers.push(h);
    return () => {
      this.handlers = this.handlers.filter((x) => x !== h);
    };
  }
  emit(payload: T): void {
    for (const h of this.handlers) {
      Promise.resolve()
        .then(() => h(payload))
        .catch((err: unknown) => logger.warn({ err }, 'after-commit handler failed'));
    }
  }
}

export interface RiderLocationMessage {
  riderId: string;
  lat: number;
  lng: number;
  ts: number; // epoch ms (Redis server time)
}

export const eventBus = {
  /** A rider location ping was stored. */
  riderLocation: new Topic<RiderLocationMessage>(),
  /** Order history rows that were just committed. */
  orderEvents: new Topic<OrderEventMessage[]>(),
  /** Outbox rows were just committed; relay may publish them immediately. */
  outboxWritten: new Topic<void>(),
};

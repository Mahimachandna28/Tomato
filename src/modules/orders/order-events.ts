import type { OrderEvent, OrderStatus, Prisma, Role } from '@prisma/client';
import type { Tx } from '../../database/prisma';
import type { OrderEventMessage } from '../../common/utils/event-bus';

export interface RecordEventInput {
  orderId: string;
  type: string;
  fromStatus?: OrderStatus | null;
  toStatus?: OrderStatus | null;
  actorRole?: Role | null;
  actorId?: string | null;
  payload?: Record<string, unknown>;
}

/** Appends to the order's history inside the caller's transaction. */
export async function recordOrderEvent(tx: Tx, input: RecordEventInput): Promise<OrderEventMessage> {
  const row = await tx.orderEvent.create({
    data: {
      orderId: input.orderId,
      type: input.type,
      fromStatus: input.fromStatus ?? null,
      toStatus: input.toStatus ?? null,
      actorRole: input.actorRole ?? null,
      actorId: input.actorId ?? null,
      payload: (input.payload ?? {}) as Prisma.InputJsonValue,
    },
  });
  return toMessage(row);
}

export function toMessage(row: OrderEvent): OrderEventMessage {
  return {
    id: row.id.toString(),
    orderId: row.orderId,
    type: row.type,
    fromStatus: row.fromStatus,
    toStatus: row.toStatus,
    payload: (row.payload ?? {}) as Record<string, unknown>,
    createdAt: row.createdAt.toISOString(),
  };
}

/** Enqueues durable async work in the same transaction (transactional outbox). */
export async function writeOutbox(
  tx: Tx,
  input: {
    aggregateType: string;
    aggregateId: string;
    eventType: string;
    payload?: Record<string, unknown>;
    delayMs?: number;
  },
): Promise<void> {
  await tx.outboxEvent.create({
    data: {
      aggregateType: input.aggregateType,
      aggregateId: input.aggregateId,
      eventType: input.eventType,
      payload: (input.payload ?? {}) as Prisma.InputJsonValue,
      availableAt: new Date(Date.now() + (input.delayMs ?? 0)),
    },
  });
}

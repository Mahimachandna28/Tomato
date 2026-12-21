import type { OrderStatus, PaymentStatus, Prisma } from '@prisma/client';
import { prisma, type Tx } from '../../database/prisma';

export const orderInclude = {
  items: true,
  assignedRider: { select: { id: true, name: true } },
  restaurant: { select: { id: true, name: true, lat: true, lng: true, address: true, prepMinutes: true } },
} satisfies Prisma.OrderInclude;

export type OrderWithRelations = Prisma.OrderGetPayload<{ include: typeof orderInclude }>;

export interface LockedOrderRow {
  id: string;
  status: OrderStatus;
  payment_status: PaymentStatus;
  customer_id: string;
  restaurant_id: string;
  assigned_rider_id: string | null;
  total: number;
}

export const ordersRepository = {
  findById(id: string, db: Tx | typeof prisma = prisma): Promise<OrderWithRelations | null> {
    return db.order.findUnique({ where: { id }, include: orderInclude });
  },

  /** SELECT ... FOR UPDATE: serializes all writers of this order for the transaction. */
  async lockById(tx: Tx, id: string): Promise<LockedOrderRow | null> {
    const rows = await tx.$queryRaw<LockedOrderRow[]>`
      SELECT id, status, payment_status, customer_id, restaurant_id, assigned_rider_id, total
        FROM orders WHERE id = ${id}::uuid FOR UPDATE`;
    return rows[0] ?? null;
  },

  list(where: Prisma.OrderWhereInput, limit: number): Promise<OrderWithRelations[]> {
    return prisma.order.findMany({ where, include: orderInclude, orderBy: { createdAt: 'desc' }, take: limit });
  },
};

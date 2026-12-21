import { beforeEach, describe, expect, it } from 'vitest';
import { createApp } from '../../src/app';
import { prisma } from '../../src/database/prisma';
import { resetState } from '../helpers/db';
import { createCustomer, createRestaurant } from '../helpers/factories';
import { placeOrder } from '../helpers/orders';

const app = createApp();

describe('concurrency: simultaneous order creation with the same Idempotency-Key', () => {
  beforeEach(resetState);

  it('creates exactly one order for 25 parallel identical requests', async () => {
    const c = await createCustomer();
    const r = await createRestaurant();
    const results = await Promise.all(
      Array.from({ length: 25 }, () => placeOrder(app, c.token, r.id, { key: 'race-key', total: 500 })),
    );
    expect(results.every((res) => res.status === 201)).toBe(true);
    const ids = new Set(results.map((res) => res.body.id));
    expect(ids.size).toBe(1);
    expect(await prisma.order.count()).toBe(1);
    expect(await prisma.payment.count()).toBe(1);
    expect(await prisma.idempotencyRecord.count()).toBe(1);
    expect(await prisma.orderEvent.count({ where: { type: 'order.placed' } })).toBe(1);
  });
});

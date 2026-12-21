import { describe, expect, it } from 'vitest';
import {
  CreateOrderSchema,
  UpdateStatusSchema,
  normalizeCreateOrderBody,
} from '../../src/modules/orders/orders.schemas';
import { priceOrder } from '../../src/modules/orders/orders.service';
import { AppError } from '../../src/common/errors/app-error';

const RID = '0b4a1c62-2b9a-4f61-8f0e-0b6f2fd7a8d2';

describe('order input validation', () => {
  it('accepts the canonical contract', () => {
    const r = CreateOrderSchema.safeParse({
      restaurant_id: RID,
      items: [{ name: 'Paneer', unit_price: 250, quantity: 2 }],
      delivery: { lat: 28.6, lng: 77.2 },
    });
    expect(r.success).toBe(true);
  });

  it('normalizes common aliases', () => {
    const n = normalizeCreateOrderBody({
      restaurantId: RID,
      items: [{ name: 'Dosa', price: 120, qty: 3 }],
      lat: 28.61,
      lng: 77.21,
    });
    const r = CreateOrderSchema.parse(n);
    expect(r.items?.[0]).toEqual({ name: 'Dosa', unit_price: 120, quantity: 3 });
    expect(r.delivery).toEqual({ lat: 28.61, lng: 77.21 });
  });

  it('rejects invalid coordinates, ids, quantities and empty orders', () => {
    expect(CreateOrderSchema.safeParse({ restaurant_id: 'x', total: 10 }).success).toBe(false);
    expect(CreateOrderSchema.safeParse({ restaurant_id: RID }).success).toBe(false);
    expect(CreateOrderSchema.safeParse({ restaurant_id: RID, total: 10, delivery: { lat: 91, lng: 0 } }).success).toBe(
      false,
    );
    expect(
      CreateOrderSchema.safeParse({ restaurant_id: RID, items: [{ name: 'a', unit_price: 1, quantity: 0 }] }).success,
    ).toBe(false);
    expect(CreateOrderSchema.safeParse({ restaurant_id: RID, total: 10.5 }).success).toBe(false);
    expect(CreateOrderSchema.safeParse({ restaurant_id: RID, total: -1 }).success).toBe(false);
  });

  it('prices orders from items and checks explicit totals', () => {
    expect(
      priceOrder({
        items: [
          { name: 'a', unit_price: 200, quantity: 2 },
          { name: 'b', unit_price: 100, quantity: 1 },
        ],
      }).total,
    ).toBe(500);
    expect(priceOrder({ total: 500 }).total).toBe(500);
    expect(priceOrder({ items: [{ name: 'a', quantity: 2 }] }, 250).total).toBe(500);
    expect(() => priceOrder({ items: [{ name: 'a', unit_price: 1, quantity: 1 }], total: 2 })).toThrow(AppError);
  });

  it('normalizes status values', () => {
    expect(UpdateStatusSchema.parse({ status: 'picked up' }).status).toBe('PICKED_UP');
    expect(UpdateStatusSchema.parse({ status: 'canceled' }).status).toBe('CANCELLED');
    expect(UpdateStatusSchema.safeParse({ status: 'TELEPORTED' }).success).toBe(false);
  });
});

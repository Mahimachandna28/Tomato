import { z } from 'zod';
import { latitude, longitude } from '../../common/validators/common';

const money = z
  .number({ invalid_type_error: 'must be a number' })
  .int('amounts are integer currency units')
  .nonnegative();

const ItemSchema = z.object({
  name: z.string().trim().min(1).max(120).default('Item'),
  unit_price: money.optional(),
  quantity: z.number().int().min(1).max(100).default(1),
});

const DeliverySchema = z.object({
  lat: latitude,
  lng: longitude,
  address: z.string().trim().max(300).optional(),
});

export const CreateOrderSchema = z
  .object({
    restaurant_id: z.string({ required_error: 'restaurant_id is required' }).uuid('restaurant_id must be a valid id'),
    items: z.array(ItemSchema).min(1).max(50).optional(),
    total: money.positive().max(10_000_000).optional(),
    delivery: DeliverySchema.optional(),
    notes: z.string().trim().max(500).optional(),
  })
  .refine((v) => v.items !== undefined || v.total !== undefined, {
    message: 'provide items (with unit_price) or total',
    path: ['items'],
  });
export type CreateOrderInput = z.infer<typeof CreateOrderSchema>;

type Json = Record<string, unknown>;
const pick = (o: Json, ...keys: string[]): unknown => {
  for (const k of keys) if (o[k] !== undefined && o[k] !== null) return o[k];
  return undefined;
};

/**
 * Accepts common aliases (camelCase, price/qty, lat/lng at the top level,
 * dropoff/delivery_location objects) and maps them onto the canonical
 * snake_case contract validated by CreateOrderSchema.
 */
export function normalizeCreateOrderBody(body: unknown): unknown {
  if (!body || typeof body !== 'object' || Array.isArray(body)) return body;
  const b = body as Json;
  const out: Json = {};
  out.restaurant_id = pick(b, 'restaurant_id', 'restaurantId', 'restaurant');
  if (out.restaurant_id && typeof out.restaurant_id === 'object') out.restaurant_id = (out.restaurant_id as Json).id;

  const items = pick(b, 'items', 'order_items', 'orderItems');
  if (Array.isArray(items)) {
    out.items = items.map((it) => {
      if (!it || typeof it !== 'object') return it;
      const i = it as Json;
      return {
        name: pick(i, 'name', 'item_name', 'title', 'menu_item_id', 'item_id', 'id') ?? 'Item',
        unit_price: pick(i, 'unit_price', 'unitPrice', 'price', 'amount'),
        quantity: pick(i, 'quantity', 'qty', 'count'),
      };
    });
    for (const i of out.items as Json[]) {
      if (i && typeof i.name !== 'string') i.name = String(i.name);
    }
  } else if (items !== undefined) {
    out.items = items;
  }

  out.total = pick(b, 'total', 'amount', 'total_amount', 'totalAmount');

  const loc = pick(
    b,
    'delivery',
    'delivery_location',
    'deliveryLocation',
    'dropoff',
    'drop',
    'customer_location',
    'location',
  );
  if (loc && typeof loc === 'object') {
    const l = loc as Json;
    out.delivery = {
      lat: pick(l, 'lat', 'latitude'),
      lng: pick(l, 'lng', 'lon', 'long', 'longitude'),
      address: pick(l, 'address'),
    };
  } else {
    const lat = pick(b, 'delivery_lat', 'deliveryLat', 'lat', 'latitude');
    const lng = pick(b, 'delivery_lng', 'deliveryLng', 'lng', 'lon', 'longitude');
    if (lat !== undefined || lng !== undefined) {
      out.delivery = { lat, lng, address: pick(b, 'delivery_address', 'deliveryAddress', 'address') };
    }
  }
  out.notes = pick(b, 'notes', 'instructions');
  for (const k of Object.keys(out)) if (out[k] === undefined) delete out[k];
  return out;
}

const STATUS_VALUES = ['ACCEPTED', 'READY', 'PICKED_UP', 'DELIVERED', 'CANCELLED', 'PLACED'] as const;

export const UpdateStatusSchema = z.object({
  status: z.preprocess(
    (v) =>
      typeof v === 'string'
        ? v
            .trim()
            .toUpperCase()
            .replace(/[\s-]+/g, '_')
            .replace(/^CANCELED$/, 'CANCELLED')
        : v,
    z.enum(STATUS_VALUES, { errorMap: () => ({ message: `status must be one of ${STATUS_VALUES.join(', ')}` }) }),
  ),
  reason: z.string().trim().max(300).optional(),
});
export type UpdateStatusInput = z.infer<typeof UpdateStatusSchema>;

export const ListOrdersQuery = z.object({
  status: z.enum(STATUS_VALUES).optional(),
  limit: z.coerce.number().int().min(1).max(100).default(20),
});

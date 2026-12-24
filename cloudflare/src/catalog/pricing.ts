import { z } from 'zod';
import { AppError } from '../http/errors';
import { CATALOG, COUPONS, couponIsLive, customization } from './data';
import type { MenuItemRow } from './service';

const uuid = z.string().uuid();

export const CartLineSchema = z.object({
  menu_item_id: uuid,
  quantity: z.number().int().min(1).max(20),
  /** option group id -> chosen choice ids */
  options: z.record(z.string().max(40), z.array(z.string().max(40)).max(10)).optional(),
});
export const QuoteSchema = z.object({
  restaurant_id: uuid,
  items: z.array(CartLineSchema).min(1).max(30),
  coupon: z.string().trim().toUpperCase().max(20).optional().nullable(),
});
export type QuoteInput = z.infer<typeof QuoteSchema>;

export interface QuoteLine {
  menu_item_id: string;
  name: string;
  label: string;
  is_veg: boolean;
  quantity: number;
  unit_price: number;
  line_total: number;
  options: Record<string, string[]>;
}

export interface Quote {
  restaurant_id: string;
  currency: 'INR';
  lines: QuoteLine[];
  subtotal: number;
  delivery_fee: number;
  delivery_discount: number;
  discount: number;
  coupon: { code: string; valid: boolean; message: string } | null;
  tax_rate_percent: number;
  tax: number;
  total: number;
}

/**
 * Prices a cart from the menu in D1 (never from client prices): option rules,
 * availability, coupon, delivery fee and GST. Amounts are whole rupees.
 */
export function priceCart(
  input: QuoteInput,
  restaurant: { id: string; delivery_fee: number },
  menu: MenuItemRow[],
): Quote {
  const byId = new Map(menu.map((m) => [m.id, m]));
  const lines: QuoteLine[] = input.items.map((line) => {
    const item = byId.get(line.menu_item_id);
    if (!item) {
      throw AppError.unprocessable('An item in the cart is not on this restaurant’s menu', 'ITEM_NOT_FOUND', {
        menu_item_id: line.menu_item_id,
      });
    }
    if (item.is_available !== 1) {
      throw AppError.conflict(`${item.name} is currently unavailable`, 'ITEM_UNAVAILABLE', {
        menu_item_id: item.id,
      });
    }
    const groups = customization(item.customization);
    const chosen = line.options ?? {};
    for (const key of Object.keys(chosen)) {
      if (!groups.some((g) => g.id === key)) {
        throw AppError.unprocessable(`Unknown option "${key}" for ${item.name}`, 'INVALID_OPTION');
      }
    }
    let unit = item.price;
    const picked: string[] = [];
    const options: Record<string, string[]> = {};
    for (const g of groups) {
      const ids = [...new Set(chosen[g.id] ?? [])];
      if (g.type === 'single') {
        if (ids.length > 1) throw AppError.unprocessable(`Choose one ${g.name} for ${item.name}`, 'INVALID_OPTION');
        if (g.required && ids.length === 0) {
          throw AppError.unprocessable(`${g.name} is required for ${item.name}`, 'OPTION_REQUIRED');
        }
      } else if (ids.length > (g.max ?? g.choices.length)) {
        throw AppError.unprocessable(`Choose at most ${g.max} ${g.name} for ${item.name}`, 'INVALID_OPTION');
      }
      for (const id of ids) {
        const c = g.choices.find((x) => x.id === id);
        if (!c) throw AppError.unprocessable(`Unknown choice "${id}" for ${g.name}`, 'INVALID_OPTION');
        unit += c.price;
        picked.push(c.name);
      }
      if (ids.length) options[g.id] = ids;
    }
    return {
      menu_item_id: item.id,
      name: item.name,
      label: picked.length ? `${item.name} (${picked.join(', ')})` : item.name,
      is_veg: item.is_veg === 1,
      quantity: line.quantity,
      unit_price: unit,
      line_total: unit * line.quantity,
      options,
    };
  });

  const subtotal = lines.reduce((s, l) => s + l.line_total, 0);
  const deliveryFee = restaurant.delivery_fee;
  let discount = 0;
  let deliveryDiscount = 0;
  let coupon: Quote['coupon'] = null;
  if (input.coupon) {
    const c = COUPONS.get(input.coupon);
    if (!c) coupon = { code: input.coupon, valid: false, message: 'This coupon code is not valid' };
    else if (!couponIsLive(c)) coupon = { code: c.code, valid: false, message: `${c.code} has expired` };
    else if (subtotal < c.min_subtotal) {
      coupon = {
        code: c.code,
        valid: false,
        message: `Add items worth ₹${c.min_subtotal - subtotal} more to use ${c.code}`,
      };
    } else {
      if (c.type === 'percent') discount = Math.min(Math.floor((subtotal * c.value) / 100), c.max_discount ?? subtotal);
      else if (c.type === 'flat') discount = Math.min(c.value, subtotal);
      else deliveryDiscount = deliveryFee;
      coupon = { code: c.code, valid: true, message: c.title };
    }
  }
  const rate = CATALOG.tax_rate_percent;
  const tax = Math.round(((subtotal - discount) * rate) / 100);
  const total = subtotal - discount + (deliveryFee - deliveryDiscount) + tax;
  return {
    restaurant_id: restaurant.id,
    currency: 'INR',
    lines,
    subtotal,
    delivery_fee: deliveryFee,
    delivery_discount: deliveryDiscount,
    discount,
    coupon,
    tax_rate_percent: rate,
    tax,
    total,
  };
}

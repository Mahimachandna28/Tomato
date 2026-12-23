import { createStore } from './store';
import type { Catalog, Coupon, MenuItem, Restaurant } from './types';

/**
 * Cart (one restaurant at a time), kept in localStorage. Prices here are an
 * estimate for display; checkout always re-prices on the server
 * (POST /api/checkout/quote) before an order is created.
 */
export interface CartLine {
  key: string;
  menu_item_id: string;
  name: string;
  image: string;
  is_veg: boolean;
  quantity: number;
  options: Record<string, string[]>;
  option_labels: string[];
  unit_price: number;
}
export interface Cart {
  restaurant_id: string | null;
  restaurant_slug: string | null;
  restaurant_name: string | null;
  lines: CartLine[];
  coupon: string | null;
}

const KEY = 'tomato.cart';
const empty: Cart = { restaurant_id: null, restaurant_slug: null, restaurant_name: null, lines: [], coupon: null };

function read(): Cart {
  try {
    const c = JSON.parse(localStorage.getItem(KEY) ?? 'null') as Cart | null;
    return c && Array.isArray(c.lines) ? c : empty;
  } catch {
    return empty;
  }
}

export const cart = createStore<Cart>(read());
cart.subscribe((c) => localStorage.setItem(KEY, JSON.stringify(c)));
window.addEventListener('storage', (e) => {
  if (e.key === KEY) cart.set(read());
});

export const lineKey = (itemId: string, options: Record<string, string[]>) =>
  `${itemId}|${Object.keys(options)
    .sort()
    .map((k) => `${k}:${[...(options[k] ?? [])].sort().join('+')}`)
    .join(';')}`;

export function unitPrice(item: MenuItem, options: Record<string, string[]>): { price: number; labels: string[] } {
  let price = item.price;
  const labels: string[] = [];
  for (const g of item.options) {
    for (const id of options[g.id] ?? []) {
      const c = g.choices.find((x) => x.id === id);
      if (c) {
        price += c.price;
        labels.push(c.name);
      }
    }
  }
  return { price, labels };
}

/** Default choices: the first choice of every required single-choice group. */
export function defaultOptions(item: MenuItem): Record<string, string[]> {
  const o: Record<string, string[]> = {};
  for (const g of item.options) if (g.type === 'single' && g.required && g.choices[0]) o[g.id] = [g.choices[0].id];
  return o;
}

export const cartCount = (c: Cart) => c.lines.reduce((n, l) => n + l.quantity, 0);
export const cartSubtotal = (c: Cart) => c.lines.reduce((n, l) => n + l.quantity * l.unit_price, 0);

/** Adds a line. Returns false (and changes nothing) when the cart holds another restaurant's items. */
export function addToCart(
  r: Restaurant,
  item: MenuItem,
  options: Record<string, string[]>,
  quantity = 1,
  replace = false,
): boolean {
  const c = cart.get();
  if (c.restaurant_id && c.restaurant_id !== r.id && c.lines.length && !replace) return false;
  const base = c.restaurant_id === r.id ? c : { ...empty, restaurant_id: r.id };
  const key = lineKey(item.id, options);
  const { price, labels } = unitPrice(item, options);
  const existing = base.lines.find((l) => l.key === key);
  const lines = existing
    ? base.lines.map((l) =>
        l.key === key ? { ...l, quantity: Math.min(20, l.quantity + quantity), unit_price: price } : l,
      )
    : [
        ...base.lines,
        {
          key,
          menu_item_id: item.id,
          name: item.name,
          image: item.image,
          is_veg: item.is_veg,
          quantity: Math.min(20, quantity),
          options,
          option_labels: labels,
          unit_price: price,
        },
      ];
  cart.set({ ...base, restaurant_id: r.id, restaurant_slug: r.slug, restaurant_name: r.name, lines });
  return true;
}

export function setQuantity(key: string, quantity: number) {
  cart.set((c) => {
    const lines =
      quantity <= 0
        ? c.lines.filter((l) => l.key !== key)
        : c.lines.map((l) => (l.key === key ? { ...l, quantity: Math.min(20, quantity) } : l));
    return lines.length ? { ...c, lines } : { ...empty };
  });
}

/** Quantity of an item across its option variants (for the menu stepper). */
export const itemQuantity = (c: Cart, itemId: string) =>
  c.lines.filter((l) => l.menu_item_id === itemId).reduce((n, l) => n + l.quantity, 0);

export const clearCart = () => cart.set({ ...empty });
export const setCoupon = (code: string | null) => cart.set((c) => ({ ...c, coupon: code }));

/** Client-side estimate shown before sign-in (the server quote is authoritative). */
export function estimate(c: Cart, cat: Catalog | null) {
  const r = cat?.restaurants.find((x) => x.id === c.restaurant_id);
  const subtotal = cartSubtotal(c);
  const fee = r?.delivery_fee ?? 0;
  const coupon: Coupon | undefined = cat?.coupons.find((x) => x.code === c.coupon);
  let discount = 0;
  let deliveryDiscount = 0;
  if (coupon && subtotal >= coupon.min_subtotal) {
    if (coupon.type === 'percent')
      discount = Math.min(Math.floor((subtotal * coupon.value) / 100), coupon.max_discount ?? subtotal);
    else if (coupon.type === 'flat') discount = Math.min(coupon.value, subtotal);
    else deliveryDiscount = fee;
  }
  const rate = cat?.tax_rate_percent ?? 5;
  const tax = Math.round(((subtotal - discount) * rate) / 100);
  return {
    subtotal,
    fee,
    discount,
    deliveryDiscount,
    tax,
    rate,
    total: subtotal - discount + fee - deliveryDiscount + tax,
  };
}

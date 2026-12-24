import catalog from './catalog.json';

/** Demo catalogue (sample data): photos, categories, coupons, customizations, restaurants and menus. */
export interface Choice {
  id: string;
  name: string;
  price: number;
}
export interface OptionGroup {
  id: string;
  name: string;
  type: 'single' | 'multi';
  required?: boolean;
  max?: number;
  choices: Choice[];
}
export interface Coupon {
  code: string;
  title: string;
  description: string;
  type: 'percent' | 'flat' | 'delivery';
  value: number;
  max_discount?: number;
  min_subtotal: number;
  /** false = switched off; omitted = live */
  active?: boolean;
  /** ISO date-time after which the code no longer works; omitted = no end date */
  valid_until?: string;
}
export interface SeedItem {
  slug: string;
  section: string;
  category: string;
  name: string;
  description: string;
  price: number;
  veg: boolean;
  photo: string;
  rating: number;
  rating_count: number;
  bestseller: boolean;
  customization: string | null;
}
export interface SeedRestaurant {
  email: string;
  slug: string;
  name: string;
  address: string;
  lat: number;
  lng: number;
  prep_minutes: number;
  cuisines: string[];
  categories: string[];
  rating: number;
  rating_count: number;
  cost_for_two: number;
  delivery_fee: number;
  photo: string;
  offer: string;
  veg_only: boolean;
  featured: boolean;
  items: SeedItem[];
}

export const CATALOG = catalog as unknown as {
  _note: string;
  photos: Record<string, number>;
  categories: { slug: string; name: string; photo: string }[];
  coupons: Coupon[];
  tax_rate_percent: number;
  customizations: Record<string, OptionGroup[]>;
  restaurants: SeedRestaurant[];
};

export const COUPONS = new Map(CATALOG.coupons.map((c) => [c.code, c]));

/** Is the coupon live at `now`? Switched-off and expired codes are neither shown nor accepted. */
export function couponIsLive(c: Coupon, now = Date.now()): boolean {
  return c.active !== false && (!c.valid_until || Date.parse(c.valid_until) > now);
}

/** Coupons customers can use right now, for the storefront's offer banners and coupon list. */
export function liveCoupons(now = Date.now()): Coupon[] {
  return CATALOG.coupons.filter((c) => couponIsLive(c, now));
}
export const customization = (key: string | null): OptionGroup[] => (key ? (CATALOG.customizations[key] ?? []) : []);

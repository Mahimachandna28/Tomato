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
export const customization = (key: string | null): OptionGroup[] => (key ? (CATALOG.customizations[key] ?? []) : []);

// Shapes returned by the TOMATO backend (cloudflare/src). Kept in one place so
// pages agree with the API contract.

export type { Role } from './roles'; // one role list, checked against the backend schema
import type { Role } from './roles';
export type OrderStatus = 'PLACED' | 'ACCEPTED' | 'READY' | 'PICKED_UP' | 'DELIVERED' | 'CANCELLED';
export type PaymentStatus = 'PENDING' | 'SUCCEEDED' | 'FAILED';

export interface User {
  id: string;
  email: string;
  name: string;
  role: Role;
  actor_id?: string;
}
export interface Session {
  token: string;
  user: User;
}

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

export interface Restaurant {
  id: string;
  slug: string;
  name: string;
  address: string | null;
  lat: number;
  lng: number;
  is_open: boolean;
  cuisines: string[];
  categories: string[];
  rating: number;
  rating_count: number;
  cost_for_two: number;
  delivery_fee: number;
  image: string;
  offer: string | null;
  veg_only: boolean;
  featured: boolean;
  prep_minutes: number;
  distance_km: number | null;
  delivery_minutes: { min: number; max: number };
  serviceable: boolean;
  /** why it can't take an order for the delivery point now (null = it can) */
  unavailable_reason?: 'INACTIVE' | 'CLOSED' | 'OUT_OF_DELIVERY_AREA' | null;
  /** Fields below come from migration 0007 (India catalogue); older backends omit them. */
  delivery_radius_km?: number;
  is_active?: boolean;
  is_demo?: boolean;
  city?: string | null;
  city_slug?: string | null;
  state?: string | null;
  locality?: string | null;
  postcode?: string | null;
  description?: string | null;
  hours?: { opens: string; closes: string } | null;
}

export interface MenuItem {
  id: string;
  slug: string;
  restaurant_id: string;
  section: string;
  category: string;
  name: string;
  description: string;
  price: number;
  is_veg: boolean;
  image: string;
  rating: number;
  rating_count: number;
  bestseller: boolean;
  is_available: boolean;
  options: OptionGroup[];
}

export interface Category {
  slug: string;
  name: string;
  photo: string;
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

export interface Catalog {
  note: string;
  photos: Record<string, number>;
  categories: Category[];
  coupons: Coupon[];
  tax_rate_percent: number;
  restaurants: Restaurant[];
  items: MenuItem[];
  /** The delivery point the list was filtered for (null when no point was sent). */
  location?: {
    lat: number;
    lng: number;
    serviceable: boolean;
    restaurant_count: number;
    city: string | null;
    nearest_city: { slug: string; name: string; state: string; distance_km: number } | null;
  } | null;
}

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

export interface Order {
  id: string;
  status: OrderStatus;
  total: number;
  currency: string;
  customer_id: string;
  restaurant_id: string;
  restaurant: { id: string; name: string; lat: number; lng: number };
  payment_status: PaymentStatus;
  dispatch_status: string;
  rider_id: string | null;
  rider: { id: string; name: string } | null;
  batch_id: string | null;
  items: { name: string; unit_price: number; quantity: number }[];
  delivery: { lat: number; lng: number; address: string | null };
  notes: string | null;
  cancel_reason: string | null;
  timestamps: Record<
    | 'created_at'
    | 'paid_at'
    | 'accepted_at'
    | 'ready_at'
    | 'assigned_at'
    | 'picked_up_at'
    | 'delivered_at'
    | 'cancelled_at',
    string | null
  >;
}

/** An unpaid storefront checkout (GET /api/checkout/sessions/:id). It is not an order yet. */
export interface CheckoutView {
  order: Omit<Order, 'status'> & { status: 'AWAITING_PAYMENT' | 'CANCELLED' };
  details: OrderDetails;
  checkout: {
    id: string;
    status: 'AWAITING_PAYMENT' | 'PLACED' | 'CANCELLED';
    payment_status: PaymentStatus;
    refund_required: boolean;
    order_id: string | null;
  };
}

export interface OrderDetails {
  order_id: string;
  restaurant: {
    id: string;
    slug: string | null;
    name: string;
    address: string | null;
    lat: number;
    lng: number;
    image: string | null;
  } | null;
  rider: { id: string; name: string; lat: number | null; lng: number | null } | null;
  delivery: { lat: number; lng: number; address: string | null };
  contact: { name: string; phone: string | null; label: string | null };
  pricing: {
    subtotal: number;
    delivery_fee: number;
    tax: number;
    discount: number;
    coupon: string | null;
    total: number;
    lines: QuoteLine[];
  } | null;
}

export interface Eta {
  eta_seconds: number | null;
  eta_at: string | null;
  remaining_km: number | null;
  stage: string;
  confidence: string;
  disclaimer: string;
}

export interface Offer {
  offer_id: string;
  order_id: string;
  status: string;
  expires_at: string;
  expires_in_ms: number;
  distance_km: number | null;
  total: number;
  batch_with_order_id: string | null;
  pickup: { restaurant_id: string; name: string; lat: number; lng: number };
  dropoff: { lat: number; lng: number };
}

export interface Address {
  id: string;
  label: string;
  address: string;
  lat: number;
  lng: number;
  is_default: boolean;
}

export interface LatLng {
  lat: number;
  lng: number;
}

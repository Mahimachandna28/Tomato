import { CITIES, type City, type Locality } from './cities';
import { CONCEPTS, conceptBySlug, type Concept } from './concepts';

/**
 * Deterministic generator for the India-wide demo catalogue.
 *
 * Every value (ids, names, positions, menus, prices, ratings) is derived from
 * stable strings with a seeded hash, so the output is identical on every run
 * and in every environment. Re-running the seed therefore upserts the same rows
 * instead of creating new ones.
 *
 * To add a city: add it to cities.ts and give it a concept list below.
 */

/** Concepts per city, in order. Each entry becomes one restaurant; localities are assigned round-robin. */
export const CITY_PLAN: Record<string, string[]> = {
  'delhi-ncr': [
    'punjabi',
    'mughlai',
    'street-food',
    'momos',
    'indo-chinese',
    'healthy',
    'bakery',
    'italian',
    'south-tiffin',
    'continental',
    'rolls',
    'desserts',
    'biryani',
    'burgers',
  ],
  mumbai: [
    'street-food',
    'punjabi',
    'kerala',
    'indo-chinese',
    'pizza',
    'bakery',
    'healthy',
    'biryani',
    'gujarati',
    'continental',
    'south-tiffin',
    'desserts',
    'burgers',
    'italian',
  ],
  bengaluru: [
    'south-tiffin',
    'kerala',
    'healthy',
    'pizza',
    'biryani',
    'momos',
    'bakery',
    'punjabi',
    'continental',
    'south-tiffin',
    'indo-chinese',
    'desserts',
    'burgers',
  ],
  hyderabad: [
    'biryani',
    'biryani',
    'south-tiffin',
    'mughlai',
    'indo-chinese',
    'pizza',
    'healthy',
    'bakery',
    'punjabi',
    'desserts',
    'biryani',
  ],
  chennai: [
    'south-tiffin',
    'south-tiffin',
    'kerala',
    'biryani',
    'indo-chinese',
    'bakery',
    'healthy',
    'pizza',
    'punjabi',
    'desserts',
    'south-tiffin',
  ],
  kolkata: [
    'bengali',
    'bengali',
    'rolls',
    'indo-chinese',
    'mughlai',
    'desserts',
    'bakery',
    'biryani',
    'continental',
    'street-food',
    'bengali',
  ],
  pune: ['street-food', 'punjabi', 'biryani', 'pizza', 'healthy', 'bakery', 'south-tiffin', 'indo-chinese', 'desserts'],
  jaipur: ['rajasthani', 'rajasthani', 'street-food', 'punjabi', 'bakery', 'pizza', 'indo-chinese', 'desserts'],
  lucknow: ['mughlai', 'mughlai', 'street-food', 'biryani', 'punjabi', 'bakery', 'indo-chinese', 'desserts'],
  ahmedabad: ['gujarati', 'gujarati', 'street-food', 'pizza', 'south-tiffin', 'bakery', 'indo-chinese', 'desserts'],
  chandigarh: ['punjabi', 'punjabi', 'momos', 'pizza', 'bakery', 'healthy', 'street-food'],
  indore: ['street-food', 'street-food', 'gujarati', 'punjabi', 'indo-chinese', 'bakery', 'desserts'],
  kochi: ['kerala', 'kerala', 'south-tiffin', 'biryani', 'bakery', 'continental', 'indo-chinese'],
  bhopal: ['mughlai', 'biryani', 'street-food', 'punjabi', 'bakery', 'indo-chinese'],
  patna: ['street-food', 'punjabi', 'mughlai', 'indo-chinese', 'bakery', 'desserts'],
  bhubaneswar: ['bengali', 'south-tiffin', 'street-food', 'biryani', 'indo-chinese', 'bakery'],
  guwahati: ['momos', 'bengali', 'indo-chinese', 'punjabi', 'bakery', 'biryani'],
  nagpur: ['street-food', 'punjabi', 'biryani', 'indo-chinese', 'bakery', 'desserts'],
  surat: ['gujarati', 'street-food', 'pizza', 'indo-chinese', 'bakery', 'desserts'],
  dehradun: ['momos', 'punjabi', 'bakery', 'healthy', 'street-food', 'italian'],
};

/** 32-bit FNV-1a with a seed. */
function fnv(str: string, seed: number): number {
  let h = (0x811c9dc5 ^ seed) >>> 0;
  for (let i = 0; i < str.length; i++) {
    h ^= str.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  // final avalanche (murmur3 fmix32)
  h ^= h >>> 16;
  h = Math.imul(h, 0x85ebca6b) >>> 0;
  h ^= h >>> 13;
  h = Math.imul(h, 0xc2b2ae35) >>> 0;
  h ^= h >>> 16;
  return h >>> 0;
}

/** Stable RFC 4122-shaped id (version 5 bits, variant 10xx) derived from a name. */
export function stableUuid(name: string): string {
  const hex = [1, 2, 3, 4]
    .map((s) =>
      fnv(name, s * 0x9e3779b1)
        .toString(16)
        .padStart(8, '0'),
    )
    .join('');
  const v = `5${hex.slice(13, 16)}`;
  const variant = ((parseInt(hex[16]!, 16) & 0x3) | 0x8).toString(16) + hex.slice(17, 20);
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${v}-${variant}-${hex.slice(20, 32)}`;
}

/** Deterministic random stream for a key: returns floats in [0, 1). */
function rng(key: string) {
  let n = 0;
  return () => fnv(`${key}#${n++}`, 7) / 4294967296;
}

export interface IndiaItem {
  id: string;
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
  available: boolean;
  prep_minutes: number;
  customization: string | null;
}

export interface IndiaRestaurant {
  id: string;
  user_id: string;
  email: string;
  slug: string;
  name: string;
  concept: string;
  city: string;
  city_slug: string;
  state: string;
  locality: string;
  locality_slug: string;
  postcode: string | null;
  address: string;
  lat: number;
  lng: number;
  description: string;
  cuisines: string[];
  categories: string[];
  photo: string;
  rating: number;
  rating_count: number;
  cost_for_two: number;
  delivery_fee: number;
  prep_minutes: number;
  delivery_radius_km: number;
  opens_at: string;
  closes_at: string;
  is_active: boolean;
  offer: string;
  veg_only: boolean;
  featured: boolean;
  items: IndiaItem[];
}

const TIER_PRICE = { 1: 1, 2: 0.92, 3: 0.85 } as const;
const TIER_FEE = { 1: [29, 39, 49], 2: [25, 29, 35], 3: [19, 25, 29] } as const;
// Offers name only coupons that exist in catalog.json (and that checkout accepts).
const OFFERS = [
  '50% off up to ₹100 · code TOMATO50',
  'Free delivery above ₹299 · code FREEDEL',
  'Flat ₹120 off above ₹599 · code FLAT120',
  '50% off up to ₹100 · code TOMATO50',
  'Free delivery above ₹299 · code FREEDEL',
  '',
];
const STREETS = ['Main Road', 'Market Road', 'High Street', 'Station Road', 'Link Road', 'Ring Road', 'Club Road'];
const PLACES = ['Ground Floor', 'Shop', 'Unit', 'Plot'];

/** Indian menu prices: round to a price ending in 9 (₹199, ₹249 ...). */
function inr(n: number): number {
  if (n < 100) return Math.max(29, Math.round(n / 10) * 10 - 1);
  return Math.round(n / 10) * 10 - 1;
}

function pickMenu(concept: Concept, key: string, tier: 1 | 2 | 3): IndiaItem[] {
  const r = rng(`menu:${key}`);
  const pool = concept.dishes;
  const count = Math.min(pool.length, 8 + Math.floor(r() * 8)); // 8..15
  // Shuffle a copy deterministically, take `count`, then restore menu order.
  const order = pool.map((d, i) => ({ d, i, k: r() }));
  order.sort((a, b) => a.k - b.k);
  let chosen = order.slice(0, count);
  // A mixed kitchen always offers both veg and non-veg dishes.
  if (!concept.veg_only) {
    for (const want of [true, false]) {
      if (!chosen.some((c) => c.d.veg === want)) {
        const extra = order.slice(count).find((c) => c.d.veg === want);
        if (extra) chosen = [...chosen.slice(0, -1), extra];
      }
    }
  }
  chosen.sort((a, b) => a.i - b.i);
  const factor = TIER_PRICE[tier] * (0.9 + r() * 0.22);
  const best = new Set([Math.floor(r() * chosen.length), Math.floor(r() * chosen.length)]);
  return chosen.map(({ d }, i) => {
    const ir = rng(`item:${key}:${d.slug}`);
    return {
      id: stableUuid(`tomato-item:${key}:${d.slug}`),
      slug: d.slug,
      section: d.section,
      category: d.category,
      name: d.name,
      description: d.description,
      price: inr(d.price * factor * (0.96 + ir() * 0.08)),
      veg: d.veg,
      photo: d.photo,
      rating: Math.round((3.8 + ir() * 1.0) * 10) / 10,
      rating_count: 20 + Math.floor(ir() * 900),
      bestseller: best.has(i),
      // About one dish in thirty is "sold out" so availability shows up in the demo.
      available: ir() > 0.035,
      prep_minutes: Math.max(3, d.prep + Math.floor(ir() * 4) - 1),
      customization: d.customization,
    };
  });
}

function placeNear(loc: Locality, key: string): { lat: number; lng: number } {
  const r = rng(`pos:${key}`);
  const dist = 0.08 + r() * 0.52; // 80 m to 600 m from the locality centre
  const angle = r() * Math.PI * 2;
  const dLat = (dist / 111.32) * Math.cos(angle);
  const dLng = (dist / (111.32 * Math.cos((loc.lat * Math.PI) / 180))) * Math.sin(angle);
  return { lat: Math.round((loc.lat + dLat) * 1e5) / 1e5, lng: Math.round((loc.lng + dLng) * 1e5) / 1e5 };
}

function buildCity(city: City): IndiaRestaurant[] {
  const plan = CITY_PLAN[city.slug] ?? [];
  const used = new Map<string, number>();
  return plan.map((conceptSlug, idx) => {
    const concept = conceptBySlug.get(conceptSlug);
    if (!concept) throw new Error(`unknown concept ${conceptSlug} in ${city.slug}`);
    const nth = used.get(conceptSlug) ?? 0;
    used.set(conceptSlug, nth + 1);
    // Offset the brand by city so neighbouring cities do not all start with the same name.
    const brandIdx = (nth + fnv(city.slug, 3)) % concept.brands.length;
    const name = concept.brands[brandIdx]!;
    const loc = city.localities[idx % city.localities.length]!;
    const nameSlug = name
      .toLowerCase()
      .replace(/[’']/g, '')
      .replace(/&/g, 'and')
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-|-$/g, '');
    const slug = `${nameSlug}-${loc.slug}-${city.slug}`;
    const key = slug;
    const r = rng(`rest:${key}`);
    const items = pickMenu(concept, key, city.tier);
    const avg = items.reduce((s, i) => s + i.price, 0) / items.length;
    const pos = placeNear(loc, key);
    const fees = TIER_FEE[city.tier];
    const photos = [concept.photo, ...new Set(items.map((i) => i.photo))];
    const place = PLACES[Math.floor(r() * PLACES.length)]!;
    const no = 1 + Math.floor(r() * 120);
    const street = `${loc.name.split(',')[0]} ${STREETS[Math.floor(r() * STREETS.length)]}`;
    const email = `${slug}@partners.tomato.local`;
    return {
      id: stableUuid(`tomato-restaurant:${slug}`),
      user_id: stableUuid(`tomato-user:${email}`),
      email,
      slug,
      name,
      concept: concept.slug,
      city: city.name,
      city_slug: city.slug,
      state: city.state,
      locality: loc.name,
      locality_slug: loc.slug,
      postcode: loc.pin,
      address: `${place} ${no}, ${street}, ${loc.name}, ${city.name}, ${city.state}${loc.pin ? ` ${loc.pin}` : ''}`,
      lat: pos.lat,
      lng: pos.lng,
      description: `${concept.tagline} Delivering around ${loc.name}, ${city.name}.`,
      cuisines: concept.cuisines,
      categories: concept.categories,
      photo: photos[Math.floor(r() * photos.length)]!,
      rating: Math.round((3.7 + r() * 1.1) * 10) / 10,
      rating_count: 60 + Math.floor(r() ** 2 * 6000),
      cost_for_two: Math.max(150, Math.round((avg * 2.2) / 50) * 50),
      delivery_fee: fees[Math.floor(r() * fees.length)]!,
      prep_minutes: Math.max(8, concept.prep + Math.floor(r() * 7) - 3),
      delivery_radius_km: city.radius_km,
      opens_at: concept.opens,
      closes_at: concept.closes,
      // The 11th restaurant in the largest cities is listed as inactive (temporarily closed
      // on the platform), so the demo and the tests cover hidden restaurants.
      is_active: idx !== 10,
      offer: OFFERS[Math.floor(r() * OFFERS.length)]!,
      veg_only: concept.veg_only === true,
      featured: idx < 2,
      items,
    };
  });
}

let cached: IndiaRestaurant[] | null = null;

/** The generated India catalogue (about 170 restaurants), memoised per isolate. */
export function indiaRestaurants(): IndiaRestaurant[] {
  cached ??= CITIES.flatMap(buildCity);
  return cached;
}

export { CITIES, CONCEPTS };

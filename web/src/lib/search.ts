import { api } from './api';
import type { LatLng } from './types';

/** GET /api/search: dishes, restaurants and categories that deliver to the point. */
export interface SearchResult {
  query: string;
  location: { lat: number; lng: number; restaurant_count: number };
  dishes: {
    id: string;
    slug: string;
    name: string;
    price: number;
    is_veg: boolean;
    is_available: boolean;
    category: string;
    category_name: string | null;
    image: string | null;
    thumb_url: string | null;
    restaurant: {
      id: string;
      slug: string;
      name: string;
      cuisines: string[];
      distance_km: number | null;
      delivery_minutes: { min: number; max: number };
    };
  }[];
  restaurants: {
    id: string;
    slug: string;
    name: string;
    cuisines: string[];
    rating: number;
    distance_km: number | null;
    delivery_minutes: { min: number; max: number };
    veg_only: boolean;
    image: string | null;
    thumb_url: string | null;
  }[];
  categories: { slug: string; name: string; thumb_url: string | null }[];
  total: { dishes: number; restaurants: number };
}

const MAX_CACHED = 40;
const cache = new Map<string, SearchResult>();
const inflight = new Map<string, Promise<SearchResult>>();

/** Cache key: the trimmed, lower-case query and the delivery point (≈11 m). */
export const searchKey = (q: string, p: LatLng) =>
  `${q.trim().toLowerCase().replace(/\s+/g, ' ')}|${p.lat.toFixed(4)},${p.lng.toFixed(4)}`;

export const cachedSearch = (q: string, p: LatLng) => cache.get(searchKey(q, p));

/**
 * Searches on the server for the delivery point. Results are cached per
 * query and point, and identical requests in flight are shared.
 */
export function searchFood(q: string, p: LatLng): Promise<SearchResult> {
  const key = searchKey(q, p);
  const hit = cache.get(key);
  if (hit) return Promise.resolve(hit);
  const running = inflight.get(key);
  if (running) return running;
  const req = api<SearchResult>(
    'GET',
    `/api/search?q=${encodeURIComponent(q.trim())}&lat=${p.lat}&lng=${p.lng}&limit=12`,
    undefined,
    { auth: false },
  )
    .then((r) => {
      cache.set(key, r);
      if (cache.size > MAX_CACHED) cache.delete(cache.keys().next().value!);
      return r;
    })
    .finally(() => inflight.delete(key));
  inflight.set(key, req);
  return req;
}

const RECENT_KEY = 'tomato.recent-searches';

export function recentSearches(): string[] {
  try {
    const v = JSON.parse(localStorage.getItem(RECENT_KEY) ?? '[]');
    return Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string').slice(0, 5) : [];
  } catch {
    return [];
  }
}

export function rememberSearch(q: string) {
  const t = q.trim();
  if (t.length < 2) return;
  const next = [t, ...recentSearches().filter((x) => x.toLowerCase() !== t.toLowerCase())].slice(0, 5);
  try {
    localStorage.setItem(RECENT_KEY, JSON.stringify(next));
  } catch {
    /* private mode: nothing to remember */
  }
}

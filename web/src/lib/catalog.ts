import { api } from './api';
import { deliveryPoint } from './location';
import { createStore } from './store';
import type { Catalog, MenuItem, Restaurant } from './types';

/** The storefront catalogue, loaded once per delivery point and shared by all pages. */
export const catalog = createStore<{ data: Catalog | null; error: string | null; loading: boolean }>({
  data: null,
  error: null,
  loading: false,
});

let inflight: Promise<void> | null = null;
let inflightFor = '';
let loadedFor = '';
let seq = 0;

/** Loads the restaurants that deliver to the current delivery point. A newer
 *  point always wins: a response for a point the customer has moved away from
 *  is dropped, so another city's restaurants never flash up. */
export function loadCatalog(force = false): Promise<void> {
  const p = deliveryPoint.get();
  const key = `${p.lat.toFixed(4)},${p.lng.toFixed(4)}`;
  if (!force && key === loadedFor && catalog.get().data) return Promise.resolve();
  if (inflight && !force && key === inflightFor) return inflight;
  const mine = ++seq;
  inflightFor = key;
  // Another point: drop the old list at once (skeletons show) rather than keep
  // showing restaurants that may not deliver to the new address.
  catalog.set((c) => ({ data: key === loadedFor ? c.data : null, loading: true, error: null }));
  inflight = api<Catalog>('GET', `/api/catalog?lat=${p.lat}&lng=${p.lng}`, undefined, { auth: false })
    .then((data) => {
      if (mine !== seq) return;
      loadedFor = key;
      catalog.set({ data, error: null, loading: false });
    })
    .catch((err: unknown) => {
      if (mine !== seq) return;
      const msg =
        (err as { status?: number }).status === 404
          ? 'This backend does not provide the TOMATO storefront catalogue.'
          : 'We could not load restaurants. Please check your connection and retry.';
      catalog.set((c) => ({ ...c, error: msg, loading: false }));
    })
    .finally(() => {
      if (mine === seq) inflight = null;
    });
  return inflight;
}

deliveryPoint.subscribe(() => void loadCatalog());

export const restaurantById = (c: Catalog, id: string): Restaurant | undefined =>
  c.restaurants.find((r) => r.id === id);
export const itemsOf = (c: Catalog, restaurantId: string): MenuItem[] =>
  c.items.filter((i) => i.restaurant_id === restaurantId);

/** Lower-case, accent-free text for matching. */
const norm = (s: string) =>
  s
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '');

export function searchCatalog(c: Catalog, q: string) {
  const terms = norm(q).split(/\s+/).filter(Boolean);
  const hit = (text: string) => terms.every((t) => text.includes(t));
  const cats = c.categories.filter((x) => terms.length && hit(norm(x.name)));
  const restaurants = c.restaurants.filter(
    (r) => !terms.length || hit(norm([r.name, ...r.cuisines, ...r.categories, r.address ?? ''].join(' '))),
  );
  const byRest = new Map(c.restaurants.map((r) => [r.id, r]));
  const items = c.items.filter((i) => {
    const r = byRest.get(i.restaurant_id);
    return !terms.length || hit(norm([i.name, i.description, i.section, i.category, r?.name ?? ''].join(' ')));
  });
  return { categories: cats, restaurants, items };
}

import { env } from 'cloudflare:workers';
import { beforeAll, describe, expect, it } from 'vitest';
import { CITIES } from '../src/catalog/india/cities';
import { indiaRestaurants, stableUuid } from '../src/catalog/india/plan';
import { haversineKm } from '../src/catalog/service';
import { seedCatalog, seedRows } from '../src/catalog/seed';
import { loadConfig } from '../src/env';
import { call } from './helpers';

/** A real customer address in each city, as the manual-address form or a popular area would send it. */
const ADDRESSES = {
  'Delhi NCR': { address: 'C-14, Saket, New Delhi 110017', lat: 28.5245, lng: 77.2066 },
  Mumbai: { address: 'Flat 3, Hill Road, Bandra West, Mumbai 400050', lat: 19.0544, lng: 72.8333 },
  Bengaluru: { address: '42, 5th Block, Koramangala, Bengaluru 560095', lat: 12.9352, lng: 77.6245 },
  Hyderabad: { address: 'Plot 7, DLF Road, Gachibowli, Hyderabad 500032', lat: 17.4401, lng: 78.3489 },
  Chennai: { address: '12, Usman Road, T. Nagar, Chennai 600017', lat: 13.0418, lng: 80.2341 },
  Kolkata: { address: '22, Park Street, Kolkata 700016', lat: 22.553, lng: 88.352 },
} as const;

interface Rest {
  id: string;
  slug: string;
  name: string;
  city: string;
  city_slug: string;
  locality: string;
  lat: number;
  lng: number;
  is_open: boolean;
  is_active: boolean;
  is_demo: boolean;
  serviceable: boolean;
  distance_km: number;
  delivery_radius_km: number;
  rating: number;
  image: string;
  description: string;
  address: string;
  hours: { opens: string; closes: string } | null;
}
interface Item {
  id: string;
  slug: string;
  restaurant_id: string;
  image: string;
  price: number;
  is_veg: boolean;
  is_available: boolean;
  prep_minutes: number | null;
}
interface Catalog {
  restaurants: Rest[];
  items: Item[];
  photos: Record<string, number>;
  location: {
    restaurant_count: number;
    city: string | null;
    nearest_city: { name: string; distance_km: number } | null;
  } | null;
}

const catalogAt = async (lat: number, lng: number) => {
  const r = await call<Catalog>('GET', `/api/catalog?lat=${lat}&lng=${lng}`);
  expect(r.status).toBe(200);
  return r.body;
};

/** The point `km` due north of a position. */
const north = (p: { lat: number; lng: number }, km: number) => ({ lat: p.lat + km / 111.195, lng: p.lng });

let customer: string;

beforeAll(async () => {
  await seedCatalog(env.DB, loadConfig(env));
  const reg = await call('POST', '/api/auth/register', {
    headers: { 'cf-connecting-ip': '203.0.113.90' },
    body: {
      role: 'customer',
      email: `india-${crypto.randomUUID()}@example.com`,
      password: 'Sup3rSecret!',
      name: 'Ira',
    },
  });
  expect(reg.status, JSON.stringify(reg.body)).toBe(201);
  customer = reg.body.token;
});

describe('India demo dataset', () => {
  it('covers 20 cities with about 150-200 complete, clearly-demo restaurants', () => {
    const rows = seedRows();
    expect(rows.length).toBeGreaterThanOrEqual(150);
    expect(rows.length).toBeLessThanOrEqual(200);
    const cities = new Set(rows.map((r) => r.city));
    expect(cities.size).toBe(20);
    for (const c of CITIES) {
      const inCity = rows.filter((r) => r.city_slug === c.slug);
      expect(inCity.length, c.name).toBeGreaterThanOrEqual(6);
      expect(new Set(inCity.map((r) => r.locality)).size, c.name).toBeGreaterThanOrEqual(4);
    }
    // unique, stable identifiers
    expect(new Set(rows.map((r) => r.slug)).size).toBe(rows.length);
    expect(new Set(rows.map((r) => r.id)).size).toBe(rows.length);
    const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-5[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
    for (const r of rows) {
      expect(r.id).toMatch(uuid);
      for (const it of r.items) expect(it.id).toMatch(uuid);
    }
    for (const r of indiaRestaurants()) {
      expect(r.items.length, r.slug).toBeGreaterThanOrEqual(8);
      expect(r.items.length, r.slug).toBeLessThanOrEqual(15);
      expect(r.email.endsWith('@partners.tomato.local'), r.slug).toBe(true);
      expect(r.address).toContain(r.city);
      expect(r.address).toContain(r.state);
      expect(r.description.length).toBeGreaterThan(30);
      expect(r.opens_at).toMatch(/^\d\d:\d\d$/);
      expect(r.closes_at).toMatch(/^\d\d:\d\d$/);
      expect(r.prep_minutes).toBeGreaterThan(0);
      expect(r.delivery_radius_km).toBeGreaterThan(0);
      // a restaurant sits within ~600 m of its locality centre, inside its city
      const city = CITIES.find((c) => c.slug === r.city_slug)!;
      const loc = city.localities.find((l) => l.slug === r.locality_slug)!;
      expect(haversineKm(r, loc), r.slug).toBeLessThan(0.65);
      for (const it of r.items) {
        expect(it.price, `${r.slug}/${it.slug}`).toBeGreaterThanOrEqual(29);
        expect(it.price).toBeLessThan(1000);
        expect(String(it.price).endsWith('9')).toBe(true);
        expect(it.prep_minutes).toBeGreaterThan(0);
      }
      if (!r.veg_only) {
        expect(r.items.some((i) => i.veg)).toBe(true);
        expect(r.items.some((i) => !i.veg)).toBe(true);
      } else {
        expect(r.items.every((i) => i.veg)).toBe(true);
      }
    }
  });

  it('is deterministic: the same ids, menus and prices on every run', () => {
    expect(JSON.stringify(seedRows())).toBe(JSON.stringify(seedRows()));
    expect(stableUuid('tomato-restaurant:x')).toBe(stableUuid('tomato-restaurant:x'));
    expect(stableUuid('a')).not.toBe(stableUuid('b'));
  });

  it('does not give two restaurants in one city identical menus', () => {
    for (const c of CITIES) {
      const menus = indiaRestaurants()
        .filter((r) => r.city_slug === c.slug)
        .map((r) => r.items.map((i) => `${i.slug}:${i.price}`).join('|'));
      expect(new Set(menus).size, c.name).toBe(menus.length);
    }
  });
});

describe('location-based discovery', () => {
  for (const [city, addr] of Object.entries(ADDRESSES)) {
    it(`a customer in ${city} sees only ${city} restaurants that deliver to them`, async () => {
      const cat = await catalogAt(addr.lat, addr.lng);
      expect(cat.restaurants.length, city).toBeGreaterThanOrEqual(3);
      expect(cat.location?.city).toBe(city);
      expect(cat.location?.nearest_city).toBeNull();
      for (const r of cat.restaurants) {
        expect(r.city, r.slug).toBe(city);
        expect(r.is_active).toBe(true);
        expect(r.serviceable).toBe(true);
        expect(r.is_demo).toBe(true);
        // distance is computed from the address coordinates and respects the restaurant's own radius
        const d = haversineKm(addr, r);
        expect(Math.abs(d - r.distance_km)).toBeLessThan(0.06);
        expect(d).toBeLessThanOrEqual(r.delivery_radius_km);
      }
      // open first, then nearest
      const open = cat.restaurants.filter((r) => r.is_open);
      for (let i = 1; i < open.length; i++)
        expect(open[i]!.distance_km).toBeGreaterThanOrEqual(open[i - 1]!.distance_km);
      // menus only for the listed restaurants, each with a photo that resolves
      const ids = new Set(cat.restaurants.map((r) => r.id));
      expect(cat.items.length).toBeGreaterThan(cat.restaurants.length * 6);
      for (const i of cat.items) {
        expect(ids.has(i.restaurant_id)).toBe(true);
        expect(cat.photos[i.image], i.image).toBeTypeOf('number');
      }
      for (const r of cat.restaurants) expect(cat.photos[r.image], r.image).toBeTypeOf('number');
    });
  }

  it('filters by locality inside a city: far-off neighbourhoods are not listed', async () => {
    // Colaba (south Mumbai) is ~30 km from Malad; Rohini (north Delhi) ~25 km from Saket.
    const colaba = await catalogAt(18.9067, 72.8147);
    expect(colaba.restaurants.length).toBeGreaterThan(0);
    expect(colaba.restaurants.some((r) => r.locality === 'Malad West')).toBe(false);
    expect(colaba.restaurants.some((r) => r.locality === 'Colaba')).toBe(true);
    const rohini = await catalogAt(28.7383, 77.1132);
    expect(rohini.restaurants.some((r) => r.locality === 'Rohini Sector 7')).toBe(true);
    expect(rohini.restaurants.some((r) => r.locality === 'Saket')).toBe(false);
    expect(rohini.restaurants.some((r) => r.locality === 'Connaught Place')).toBe(false);
  });

  it('includes a restaurant just inside its delivery radius and excludes it just outside', async () => {
    const page = await call(
      'GET',
      '/api/catalog/restaurants/' + indiaRestaurants().find((r) => r.city === 'Pune')!.slug,
    );
    const r = page.body.restaurant as Rest;
    const inside = north(r, r.delivery_radius_km - 0.3);
    const outside = north(r, r.delivery_radius_km + 0.3);
    expect((await catalogAt(inside.lat, inside.lng)).restaurants.some((x) => x.id === r.id)).toBe(true);
    expect((await catalogAt(outside.lat, outside.lng)).restaurants.some((x) => x.id === r.id)).toBe(false);
    // the restaurant page still opens from a link, flagged as not delivering there
    const far = await call('GET', `/api/catalog/restaurants/${r.slug}?lat=${outside.lat}&lng=${outside.lng}`);
    expect(far.status).toBe(200);
    expect(far.body.restaurant.serviceable).toBe(false);
  });

  it('shows nothing (with the nearest city) where no restaurant delivers', async () => {
    // Rural central India, ~150 km from Bhopal; and the Arabian Sea off Mumbai.
    const rural = await catalogAt(23.5, 79.0);
    expect(rural.restaurants).toEqual([]);
    expect(rural.items).toEqual([]);
    expect(rural.location?.restaurant_count).toBe(0);
    expect(rural.location?.nearest_city?.name).toBeTypeOf('string');
    const sea = await catalogAt(19.0, 72.2);
    expect(sea.restaurants).toEqual([]);
    expect(sea.location?.nearest_city?.name).toBe('Mumbai');
  });

  it('never lists inactive restaurants, and they cannot take orders', async () => {
    const hidden = indiaRestaurants().find((r) => !r.is_active)!;
    expect(hidden).toBeDefined();
    const cat = await catalogAt(hidden.lat, hidden.lng);
    expect(cat.restaurants.length).toBeGreaterThan(0);
    expect(cat.restaurants.some((r) => r.slug === hidden.slug)).toBe(false);
    const page = await call('GET', `/api/catalog/restaurants/${hidden.slug}?lat=${hidden.lat}&lng=${hidden.lng}`);
    expect(page.body.restaurant).toMatchObject({ is_active: false, serviceable: false });
    const item = page.body.items[0] as Item;
    const res = await call('POST', '/api/checkout/orders', {
      token: customer,
      headers: { 'Idempotency-Key': crypto.randomUUID() },
      body: {
        restaurant_id: page.body.restaurant.id,
        items: [{ menu_item_id: item.id, quantity: 1 }],
        address: { label: 'Home', address: 'Near the restaurant, test address', lat: hidden.lat, lng: hidden.lng },
        contact: { name: 'Ira Sen', phone: '98765 43210' },
      },
    });
    expect(res.status).toBe(409);
    expect(res.body.error.code).toBe('RESTAURANT_CLOSED');
  });

  it('checkout uses the same coordinates and radius as discovery', async () => {
    const addr = ADDRESSES.Mumbai;
    const cat = await catalogAt(addr.lat, addr.lng);
    const r = cat.restaurants.find((x) => x.is_open)!;
    const item = cat.items.find((i) => i.restaurant_id === r.id && i.is_available)!;
    const order = (address: { address: string; lat: number; lng: number }) =>
      call('POST', '/api/checkout/orders', {
        token: customer,
        headers: { 'Idempotency-Key': crypto.randomUUID() },
        body: {
          restaurant_id: r.id,
          items: [{ menu_item_id: item.id, quantity: 1 }],
          address: { label: 'Home', ...address },
          contact: { name: 'Ira Sen', phone: '98765 43210' },
        },
      });
    const ok = await order(addr);
    expect(ok.status, JSON.stringify(ok.body)).toBe(201);
    expect(ok.body.order.status).toBe('AWAITING_PAYMENT');
    // a Delhi address for the same Mumbai restaurant is refused
    const delhi = await order(ADDRESSES['Delhi NCR']);
    expect(delhi.status).toBe(422);
    expect(delhi.body.error.code).toBe('OUT_OF_DELIVERY_AREA');
    // just outside the radius: not listed, and not orderable
    const edge = north(r, r.delivery_radius_km + 0.3);
    expect((await catalogAt(edge.lat, edge.lng)).restaurants.some((x) => x.id === r.id)).toBe(false);
    const out = await order({ address: 'Just outside the delivery area', ...edge });
    expect(out.body.error.code).toBe('OUT_OF_DELIVERY_AREA');
  });

  it('without coordinates, keeps the old behaviour (every active restaurant)', async () => {
    const r = await call<Catalog>('GET', '/api/catalog');
    expect(r.status).toBe(200);
    expect(r.body.restaurants.length).toBe(seedRows().filter((x) => x.is_active).length);
    expect(r.body.location).toBeNull();
  });
});

describe('idempotent seeding', () => {
  const snapshot = async () => {
    const q = (sql: string) => env.DB.prepare(sql).first<{ v: string | number | null }>();
    return {
      restaurants: (await q('SELECT COUNT(*) AS v FROM restaurants'))!.v,
      profiles: (await q('SELECT COUNT(*) AS v FROM restaurant_profiles'))!.v,
      items: (await q('SELECT COUNT(*) AS v FROM menu_items'))!.v,
      partnerUsers: (await q("SELECT COUNT(*) AS v FROM users WHERE role = 'restaurant'"))!.v,
      // everything that is not catalogue data must be byte-for-byte unchanged
      others: (await q(
        "SELECT group_concat(id || ':' || email || ':' || password_hash || ':' || updated_at, ',') AS v FROM (SELECT * FROM users WHERE role <> 'restaurant' ORDER BY id)",
      ))!.v,
      customers: (await q(
        "SELECT group_concat(id || ':' || updated_at, ',') AS v FROM (SELECT * FROM customers ORDER BY id)",
      ))!.v,
      orders: (await q(
        "SELECT group_concat(id || ':' || status || ':' || updated_at, ',') AS v FROM (SELECT * FROM orders ORDER BY id)",
      ))!.v,
      checkouts: (await q(
        "SELECT group_concat(id || ':' || status || ':' || updated_at, ',') AS v FROM (SELECT * FROM checkout_sessions ORDER BY id)",
      ))!.v,
      payments: (await q(
        "SELECT group_concat(id || ':' || status || ':' || updated_at, ',') AS v FROM (SELECT * FROM payment_attempts ORDER BY id)",
      ))!.v,
      riders: (await q(
        "SELECT group_concat(id || ':' || updated_at, ',') AS v FROM (SELECT * FROM riders ORDER BY id)",
      ))!.v,
      partnerHashes: (await q(
        "SELECT group_concat(password_hash, ',') AS v FROM (SELECT password_hash FROM users WHERE role = 'restaurant' ORDER BY id)",
      ))!.v,
    };
  };

  it('running the seed again creates no duplicates and changes no customer, order, payment or rider data', async () => {
    const before = await snapshot();
    expect(before.checkouts).not.toBeNull(); // the checkout test above left real data behind
    const again = await seedCatalog(env.DB, loadConfig(env));
    expect(again).toMatchObject({ accounts_created: 0, profiles_created: 0, items_created: 0 });
    await seedCatalog(env.DB, loadConfig(env));
    expect(await snapshot()).toEqual(before);
    const dupes = await env.DB.prepare(
      'SELECT COUNT(*) AS n FROM (SELECT restaurant_id, slug FROM menu_items GROUP BY 1, 2 HAVING COUNT(*) > 1)',
    ).first<{ n: number }>();
    expect(dupes!.n).toBe(0);
    expect(before.profiles).toBe(seedRows().length);
    expect(before.items).toBe(seedRows().reduce((n, r) => n + r.items.length, 0));
  });

  it('keeps partner edits (price, availability, open/closed) across a re-seed', async () => {
    const r = indiaRestaurants().find((x) => x.city === 'Jaipur')!;
    const it0 = r.items[0]!;
    await env.DB.batch([
      env.DB.prepare('UPDATE menu_items SET price = 555, is_available = 0, name = ? WHERE id = ?').bind(
        'Chef special',
        it0.id,
      ),
      env.DB.prepare('UPDATE restaurants SET is_open = 0, prep_minutes = 41 WHERE id = ?').bind(r.id),
    ]);
    await seedCatalog(env.DB, loadConfig(env), { city: 'jaipur' });
    const item = await env.DB.prepare('SELECT price, is_available, name FROM menu_items WHERE id = ?')
      .bind(it0.id)
      .first();
    expect(item).toEqual({ price: 555, is_available: 0, name: 'Chef special' });
    const rest = await env.DB.prepare('SELECT is_open, prep_minutes FROM restaurants WHERE id = ?').bind(r.id).first();
    expect(rest).toEqual({ is_open: 0, prep_minutes: 41 });
    await env.DB.prepare('UPDATE restaurants SET is_open = 1 WHERE id = ?').bind(r.id).run();
  });

  it('seeds one city on request and leaves the rest alone', async () => {
    const res = await seedCatalog(env.DB, loadConfig(env), { city: 'dehradun' });
    expect(res).toMatchObject({ restaurants: 6, cities: 1, profiles_created: 0, items_created: 0 });
  });
});

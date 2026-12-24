// Search, one delivery rule everywhere, live coupons and role-safe sign-up.
import { env } from 'cloudflare:workers';
import { beforeAll, describe, expect, it } from 'vitest';
import { hashPassword } from '../src/auth/password';
import { CITIES } from '../src/catalog/india/cities';
import { editDistance, matchScore, searchRecords } from '../src/catalog/search-match';
import { liveCoupons } from '../src/catalog/data';
import { seedCatalog, seedRows } from '../src/catalog/seed';
import { haversineKm, serviceability } from '../src/catalog/serviceability';
import { loadConfig } from '../src/env';
import { call } from './helpers';

const locality = (name: string) => {
  for (const c of CITIES) {
    const l = c.localities.find((x) => x.name === name);
    if (l) return { city: c.name, lat: l.lat, lng: l.lng };
  }
  throw new Error(`no locality ${name}`);
};

/** The six addresses the storefront must get right. */
const PLACES = {
  'Connaught Place': locality('Connaught Place'),
  'Bandra West': locality('Bandra West'),
  Koramangala: locality('Koramangala'),
  'Banjara Hills': locality('Banjara Hills'),
  'T. Nagar': locality('T. Nagar'),
  'Park Street': locality('Park Street'),
};

interface Rest {
  id: string;
  slug: string;
  name: string;
  city: string;
  lat: number;
  lng: number;
  is_open: boolean;
  serviceable: boolean;
  unavailable_reason: string | null;
  delivery_radius_km: number;
}
interface Search {
  query: string;
  dishes: {
    id: string;
    slug: string;
    name: string;
    price: number;
    is_veg: boolean;
    category: string;
    thumb_url: string | null;
    restaurant: { id: string; slug: string; name: string };
  }[];
  restaurants: { id: string; slug: string; name: string; cuisines: string[]; thumb_url: string | null }[];
  categories: { slug: string; name: string }[];
  total: { dishes: number; restaurants: number };
}

const catalogAt = async (p: { lat: number; lng: number }) =>
  (
    await call<{ restaurants: Rest[]; items: { id: string; restaurant_id: string }[]; coupons: { code: string }[] }>(
      'GET',
      `/api/catalog?lat=${p.lat}&lng=${p.lng}`,
    )
  ).body;
const search = async (q: string, p: { lat: number; lng: number }, limit = 30) => {
  const r = await call<Search>(
    'GET',
    `/api/search?q=${encodeURIComponent(q)}&lat=${p.lat}&lng=${p.lng}&limit=${limit}`,
  );
  expect(r.status, JSON.stringify(r.body)).toBe(200);
  return r.body;
};
const register = (body: Record<string, unknown>) =>
  call('POST', '/api/auth/register', {
    headers: { 'cf-connecting-ip': `198.51.100.${Math.floor(Math.random() * 200)}` },
    body,
  });
const email = () => `ui-${crypto.randomUUID()}@example.com`;

let customer: string;
beforeAll(async () => {
  await seedCatalog(env.DB, loadConfig(env));
  const r = await register({ role: 'customer', email: email(), password: 'Sup3rSecret!', name: 'Asha' });
  expect(r.status).toBe(201);
  customer = r.body.token;
});

describe('search matcher', () => {
  it('matches whole words, prefixes, parts of words and small typos, case-insensitively', () => {
    expect(matchScore('pizza', 'Farmhouse Pizza')).toBeGreaterThan(0.9);
    expect(matchScore('PIZ', 'Farmhouse Pizza')).toBeGreaterThan(0.5);
    expect(matchScore('house', 'Farmhouse Pizza')).toBeGreaterThan(0);
    expect(matchScore('piza', 'Farmhouse Pizza')).toBeGreaterThan(0);
    expect(matchScore('biriyani', 'Chicken Dum Biryani')).toBeGreaterThan(0);
    expect(matchScore('panner tikka', 'Paneer Tikka Roll')).toBeGreaterThan(0);
    expect(matchScore('pizza', 'Butter Chicken')).toBe(0);
    expect(matchScore('', 'anything')).toBe(0);
    expect(editDistance('panner', 'paneer')).toBe(1);
    expect(editDistance('teh', 'the')).toBe(1);
  });

  it('typo matches only fill in when nothing matches properly', () => {
    const r = searchRecords(
      {
        restaurants: [
          { id: 'a', name: 'Slice Republic', cuisines: ['Pizza'], categories: [] },
          { id: 'b', name: 'Spice Route', cuisines: ['North Indian'], categories: [] },
        ],
        items: [],
        categories: [],
      },
      'spice',
    );
    expect(r.restaurants.map((x) => x.id)).toEqual(['b']);
  });
});

describe('GET /api/search', () => {
  const cp = PLACES['Connaught Place'];

  it('finds dishes by name with their restaurant, price, veg flag and a small thumbnail', async () => {
    const s = await search('margherita', cp);
    expect(s.dishes.length).toBeGreaterThan(0);
    const d = s.dishes[0]!;
    expect(d.name.toLowerCase()).toContain('margherita');
    expect(d.price).toBeGreaterThan(0);
    expect(typeof d.is_veg).toBe('boolean');
    expect(d.restaurant.name).toBeTruthy();
    // a small, cropped thumbnail, never the full-size photo
    expect(d.thumb_url).toMatch(/^https:\/\/images\.pexels\.com\/photos\/\d+\/.*&w=112&h=112&fit=crop$/);
    // the dish really belongs to that restaurant
    const menu = await call('GET', `/api/catalog/restaurants/${d.restaurant.slug}`);
    expect(menu.body.items.some((i: { id: string }) => i.id === d.id)).toBe(true);
  });

  it('finds restaurants by name, cuisines and categories; partial words and any case', async () => {
    expect((await search('spice route', cp)).restaurants[0]?.name).toBe('Spice Route');
    expect((await search('SPICE', cp)).restaurants[0]?.name).toBe('Spice Route');
    const italian = await search('italian', cp);
    expect(italian.restaurants.length).toBeGreaterThan(0);
    for (const r of italian.restaurants) expect(r.cuisines.join(' ').toLowerCase()).toContain('italian');
    const chinese = await search('chinese', cp);
    expect(chinese.categories.map((c) => c.slug)).toContain('chinese');
    const partial = await search('biry', cp);
    expect(partial.dishes.length).toBeGreaterThan(0);
    for (const d of partial.dishes.slice(0, 5)) expect(d.name.toLowerCase()).toContain('biryani');
    const typo = await search('biriyani', cp);
    expect(typo.dishes[0]?.name.toLowerCase()).toContain('biryani');
  });

  it('returns an empty result (not an error) when nothing matches, and 400 without a delivery point', async () => {
    const none = await search('xyzzyqq', cp);
    expect(none.dishes).toEqual([]);
    expect(none.restaurants).toEqual([]);
    expect(none.total).toEqual({ dishes: 0, restaurants: 0 });
    const noPoint = await call('GET', '/api/search?q=pizza');
    expect(noPoint.status).toBe(400);
    expect(noPoint.body.error.code).toBe('VALIDATION_ERROR');
    expect((await call('GET', `/api/search?q=&lat=${cp.lat}&lng=${cp.lng}`)).status).toBe(400);
  });

  for (const [name, p] of Object.entries(PLACES)) {
    it(`${name}: search and the restaurant list use the same delivery rule`, async () => {
      const cat = await catalogAt(p);
      expect(cat.restaurants.length, name).toBeGreaterThan(0);
      const listed = new Set(cat.restaurants.map((r) => r.id));
      for (const r of cat.restaurants) {
        expect(r.city, r.slug).toBe(p.city);
        expect(r.serviceable).toBe(true);
        expect(haversineKm(p, r)).toBeLessThanOrEqual(r.delivery_radius_km);
      }
      for (const q of ['chicken', 'paneer', 'a', 'dessert', 'rice']) {
        const s = await search(q, p);
        for (const d of s.dishes) expect(listed.has(d.restaurant.id), `${q}: ${d.restaurant.slug}`).toBe(true);
        for (const r of s.restaurants) expect(listed.has(r.id), `${q}: ${r.slug}`).toBe(true);
      }
    });
  }

  it('never returns another city: a Mumbai search for a Delhi-only restaurant finds nothing', async () => {
    const mumbai = await search('dragon wok', PLACES['Bandra West']);
    expect(mumbai.restaurants.map((r) => r.slug)).not.toContain('dragon-wok');
    expect(mumbai.dishes.every((d) => d.restaurant.slug !== 'dragon-wok')).toBe(true);
    expect((await search('dragon wok', PLACES['Connaught Place'])).restaurants[0]?.slug).toBe('dragon-wok');
  });

  it('excludes a restaurant just outside its radius, closed restaurants and inactive ones', async () => {
    const cat = await catalogAt(PLACES['Bandra West']);
    const r = cat.restaurants[0]!;
    // just outside its radius, due north
    const out = { lat: r.lat + (r.delivery_radius_km + 0.3) / 111.195, lng: r.lng };
    expect(serviceability(r, out).reason).toBe('OUT_OF_DELIVERY_AREA');
    expect((await catalogAt(out)).restaurants.map((x) => x.id)).not.toContain(r.id);
    expect((await search(r.name, out)).restaurants.map((x) => x.id)).not.toContain(r.id);

    const near = { lat: r.lat, lng: r.lng };
    expect((await search(r.name, near)).restaurants.map((x) => x.id)).toContain(r.id);
    await env.DB.prepare('UPDATE restaurants SET is_open = 0 WHERE id = ?').bind(r.id).run();
    try {
      expect((await catalogAt(near)).restaurants.map((x) => x.id)).not.toContain(r.id);
      expect((await search(r.name, near)).restaurants.map((x) => x.id)).not.toContain(r.id);
      const page = await call('GET', `/api/catalog/restaurants/${r.slug}?lat=${near.lat}&lng=${near.lng}`);
      expect(page.body.restaurant).toMatchObject({ serviceable: false, unavailable_reason: 'CLOSED' });
    } finally {
      await env.DB.prepare('UPDATE restaurants SET is_open = 1 WHERE id = ?').bind(r.id).run();
    }
    await env.DB.prepare('UPDATE restaurant_profiles SET is_active = 0 WHERE restaurant_id = ?').bind(r.id).run();
    try {
      expect((await search(r.name, near)).restaurants.map((x) => x.id)).not.toContain(r.id);
    } finally {
      await env.DB.prepare('UPDATE restaurant_profiles SET is_active = 1 WHERE restaurant_id = ?').bind(r.id).run();
    }
  });

  it('checkout uses the delivery coordinates with the same rule as discovery', async () => {
    const p = PLACES['Koramangala'];
    const cat = await call('GET', `/api/catalog?lat=${p.lat}&lng=${p.lng}`);
    const r = cat.body.restaurants[0] as Rest;
    const item = (
      cat.body.items as { id: string; restaurant_id: string; is_available: boolean; options: unknown[] }[]
    ).find((i) => i.restaurant_id === r.id && i.is_available && !i.options.length)!;
    const order = (lat: number, lng: number) =>
      call('POST', '/api/checkout/orders', {
        token: customer,
        headers: { 'Idempotency-Key': crypto.randomUUID() },
        body: {
          restaurant_id: r.id,
          items: [{ menu_item_id: item.id, quantity: 1 }],
          address: { label: 'Home', address: '42, 5th Block, Koramangala, Bengaluru', lat, lng },
          contact: { name: 'Asha K', phone: '9876543210' },
        },
      });
    expect((await order(p.lat, p.lng)).status).toBe(201);
    const far = PLACES['Park Street'];
    const refused = await order(far.lat, far.lng);
    expect(refused.status).toBe(422);
    expect(refused.body.error.code).toBe('OUT_OF_DELIVERY_AREA');
  });
});

describe('coupons', () => {
  it('every restaurant offer names a coupon that exists and is live', () => {
    const live = new Set(liveCoupons().map((c) => c.code));
    for (const r of seedRows()) {
      if (!r.offer) continue;
      const code = r.offer.match(/\bcode\s+([A-Z0-9]+)/)?.[1];
      expect(code, `${r.slug}: ${r.offer}`).toBeTruthy();
      expect(live.has(code!), `${r.slug}: ${r.offer}`).toBe(true);
    }
  });

  it('lists only live coupons and refuses an expired code at quote and checkout', async () => {
    const cat = await catalogAt(PLACES['Connaught Place']);
    const codes = cat.coupons.map((c) => c.code);
    expect(codes).toEqual(expect.arrayContaining(['TOMATO50', 'FLAT120', 'FREEDEL']));
    expect(codes).not.toContain('DIWALI150');
    const r = cat.restaurants.find((x) => x.slug === 'spice-route')!;
    const item = (
      cat.items as { id: string; restaurant_id: string; options?: unknown[]; is_available?: boolean }[]
    ).find((i) => i.restaurant_id === r.id && i.is_available && !i.options?.length)!;
    const quote = await call('POST', '/api/checkout/quote', {
      token: customer,
      body: { restaurant_id: r.id, items: [{ menu_item_id: item.id, quantity: 4 }], coupon: 'DIWALI150' },
    });
    expect(quote.status, JSON.stringify(quote.body)).toBe(200);
    expect(quote.body.coupon).toMatchObject({ code: 'DIWALI150', valid: false });
    expect(quote.body.coupon.message).toContain('expired');
    expect(quote.body.discount).toBe(0);
    const live = await call('POST', '/api/checkout/quote', {
      token: customer,
      body: { restaurant_id: r.id, items: [{ menu_item_id: item.id, quantity: 4 }], coupon: 'tomato50' },
    });
    expect(live.body.coupon).toMatchObject({ code: 'TOMATO50', valid: true });
  });
});

describe('one sign-in for everyone; roles come from the server', () => {
  it('a customer sign-up cannot grant itself a privileged role through extra fields', async () => {
    const e = email();
    const r = await register({
      role: 'customer',
      email: e,
      password: 'Sup3rSecret!',
      name: 'Mallory',
      is_admin: true,
      admin: true,
      roles: ['admin'],
      user: { role: 'admin' },
    });
    expect(r.status).toBe(201);
    expect(r.body.user.role).toBe('customer');
    const row = await env.DB.prepare('SELECT role FROM users WHERE email = ?').bind(e).first<{ role: string }>();
    expect(row?.role).toBe('customer');
    const me = await call('GET', '/api/auth/me', { token: r.body.token });
    expect(me.body.user.role).toBe('customer');
    // the role is in the signed token; a customer token cannot reach role-only APIs
    expect((await call('GET', '/api/admin/overview', { token: r.body.token })).status).toBe(403);
    expect((await call('GET', '/api/partner/menu', { token: r.body.token })).status).toBe(403);
    // and admin can never be requested
    const admin = await register({ role: 'admin', email: email(), password: 'Sup3rSecret!', name: 'Mallory' });
    expect(admin.status).toBe(400);
  });

  it('existing customer, restaurant, rider and admin accounts log in through the same form and keep their roles', async () => {
    const conf = loadConfig(env);
    const adminEmail = email();
    await env.DB.prepare(
      "INSERT INTO users (id, email, password_hash, role, name, created_at, updated_at) VALUES (?, ?, ?, 'admin', 'Ops', 0, 0)",
    )
      .bind(crypto.randomUUID(), adminEmail, await hashPassword('Sup3rSecret!', conf.pbkdf2Iterations))
      .run();
    const accounts: [string, string][] = [['admin', adminEmail]];
    for (const role of ['customer', 'restaurant', 'rider'] as const) {
      const e = email();
      const body: Record<string, unknown> = { role, email: e, password: 'Sup3rSecret!', name: `Test ${role}` };
      if (role === 'restaurant') Object.assign(body, { lat: 28.63, lng: 77.21 });
      expect((await register(body)).status).toBe(201);
      accounts.push([role, e]);
    }
    for (const [role, e] of accounts) {
      const login = await call('POST', '/api/auth/login', { body: { email: e, password: 'Sup3rSecret!' } });
      expect(login.status, role).toBe(200);
      expect(login.body.user.role).toBe(role);
      expect((await call('GET', '/api/auth/me', { token: login.body.token })).body.user.role).toBe(role);
    }
  });
});

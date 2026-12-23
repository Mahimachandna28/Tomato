import { env } from 'cloudflare:workers';
import { afterEach, beforeAll, describe, expect, it } from 'vitest';
import { seedCatalog } from '../src/catalog/seed';
import { loadConfig } from '../src/env';
import { formatAddress, setGeocodeFetchOverride } from '../src/geo/geocode';
import { call } from './helpers';

/** A scripted Nominatim: answers by request, records every URL and header. */
type Hit = { lat: string; lon: string; display_name: string; addresstype: string; address?: { postcode?: string } };
let requests: { url: URL; headers: Headers }[] = [];
function nominatim(answer: (url: URL) => Hit[] | 'down') {
  requests = [];
  setGeocodeFetchOverride(async (u, init) => {
    const url = new URL(u);
    requests.push({ url, headers: new Headers(init.headers) });
    const a = answer(url);
    if (a === 'down') return new Response('busy', { status: 503 });
    return Response.json(a);
  });
}
afterEach(() => setGeocodeFetchOverride(undefined));

const CP = { lat: '28.6329', lon: '77.2195' }; // Connaught Place, inside the delivery area
const FORM = {
  house: 'Flat 12, Block A',
  street: 'Barakhamba Road',
  landmark: 'Metro Gate 3',
  city: 'New Delhi',
  pin: '110001',
};
let ipN = 0;
const geocode = (body: unknown) =>
  call('POST', '/api/geocode', { body, headers: { 'cf-connecting-ip': `198.51.100.${(ipN++ % 200) + 1}` } });

beforeAll(async () => {
  await seedCatalog(env.DB, loadConfig(env));
});

describe('POST /api/geocode (manual delivery address)', () => {
  it('locates a typed address without login, from the customer’s own street, city and PIN', async () => {
    nominatim((u) =>
      u.searchParams.get('street') === 'Barakhamba Road'
        ? [
            {
              ...CP,
              display_name: 'Barakhamba Road, Connaught Place, New Delhi, 110001',
              addresstype: 'road',
              address: { postcode: '110001' },
            },
          ]
        : [],
    );
    const r = await geocode(FORM);
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    expect(r.body).toMatchObject({
      lat: 28.6329,
      lng: 77.2195,
      precision: 'street',
      address: 'Flat 12, Block A, Barakhamba Road, near Metro Gate 3, New Delhi 110001',
      attribution: '© OpenStreetMap contributors',
    });
    expect(r.body.matched).toContain('Barakhamba Road');
    // one lookup, restricted to India, with an identifying User-Agent and no personal data
    expect(requests).toHaveLength(1);
    const q = requests[0]!;
    expect(q.url.origin).toBe('https://nominatim.openstreetmap.org');
    expect(q.url.searchParams.get('countrycodes')).toBe('in');
    expect(q.url.searchParams.get('postalcode')).toBe('110001');
    expect(q.headers.get('User-Agent')).toMatch(/^TOMATO-Live\/1\.0/);
    expect(q.url.toString()).not.toContain('Flat'); // the house number is never sent
  });

  it('validates required fields and Indian 6-digit PIN codes before any lookup', async () => {
    nominatim(() => []);
    for (const pin of ['11000', '1100011', '011001', 'ABCDEF', '110 001', '']) {
      const r = await geocode({ ...FORM, pin });
      expect(r.status, pin).toBe(400);
      expect(r.body.error.code).toBe('VALIDATION_ERROR');
    }
    for (const field of ['house', 'street', 'city'] as const) {
      const r = await geocode({ ...FORM, [field]: '  ' });
      expect(r.status, field).toBe(400);
    }
    expect(requests).toHaveLength(0);
    // landmark is optional: validation passes and the lookup runs
    nominatim(() => []);
    const noLandmark = await geocode({ ...FORM, landmark: undefined, street: 'Tolstoy Marg' });
    expect(noLandmark.body.error.code).toBe('ADDRESS_NOT_FOUND');
    expect(requests.length).toBeGreaterThan(0);
  });

  it('falls back to the locality, then to the PIN code area, and says so', async () => {
    nominatim((u) =>
      u.searchParams.get('q')
        ? [
            {
              ...CP,
              display_name: 'Connaught Place, New Delhi, 110001',
              addresstype: 'suburb',
              address: { postcode: '110001' },
            },
          ]
        : [],
    );
    const loc = await geocode({ ...FORM, street: 'Inner Circle' });
    expect(loc.status).toBe(200);
    expect(loc.body.precision).toBe('locality');

    nominatim((u) =>
      u.searchParams.get('postalcode') && !u.searchParams.get('street')
        ? [
            {
              ...CP,
              display_name: '110001, New Delhi, Delhi, India',
              addresstype: 'postcode',
              address: { postcode: '110001' },
            },
          ]
        : [],
    );
    const pin = await geocode({ ...FORM, street: 'Some Unmapped Lane' });
    expect(pin.status).toBe(200);
    expect(pin.body.precision).toBe('postcode');
    expect(requests).toHaveLength(3);
  });

  it('never substitutes a location: a different PIN or a whole city is refused, and nothing found is an error', async () => {
    nominatim(() => [
      { ...CP, display_name: 'Barakhamba Road, 110002', addresstype: 'road', address: { postcode: '110002' } },
      { lat: '28.61', lon: '77.21', display_name: 'New Delhi', addresstype: 'city' },
    ]);
    const r = await geocode({ ...FORM, street: 'Barakhamba Road Extension' });
    expect(r.status).toBe(422);
    expect(r.body.error.code).toBe('ADDRESS_NOT_FOUND');
    expect(r.body).not.toHaveProperty('lat');

    nominatim(() => []);
    const none = await geocode({ ...FORM, street: 'Nowhere Street' });
    expect(none.status).toBe(422);
    expect(none.body.error.code).toBe('ADDRESS_NOT_FOUND');
  });

  it('reports the lookup service being down as 503, not as a bad address', async () => {
    nominatim(() => 'down');
    const r = await geocode({ ...FORM, street: 'Janpath' });
    expect(r.status).toBe(503);
    expect(r.body.error.code).toBe('GEOCODER_UNAVAILABLE');
  });

  it('is rate limited per IP (20 lookups a minute)', async () => {
    nominatim(() => [{ ...CP, display_name: 'Janpath, 110001', addresstype: 'road', address: { postcode: '110001' } }]);
    const headers = { 'cf-connecting-ip': '198.51.100.250' };
    const codes: number[] = [];
    for (let i = 0; i < 21; i++) codes.push((await call('POST', '/api/geocode', { body: FORM, headers })).status);
    expect(codes.slice(0, 20).every((c) => c === 200)).toBe(true);
    expect(codes[20]).toBe(429);
  });

  it('a located address is saved to the account and used for availability, checkout and the order’s delivery point', async () => {
    nominatim(() => [
      { ...CP, display_name: 'Barakhamba Road, 110001', addresstype: 'road', address: { postcode: '110001' } },
    ]);
    const loc = (await geocode(FORM)).body as { lat: number; lng: number; address: string };

    const reg = await call('POST', '/api/auth/register', {
      headers: { 'cf-connecting-ip': '203.0.113.90' },
      body: {
        role: 'customer',
        email: `manual-${crypto.randomUUID()}@example.com`,
        password: 'Sup3rSecret!',
        name: 'Manual Address',
      },
    });
    expect(reg.status).toBe(201);
    const token = reg.body.token as string;

    // existing address API, unchanged
    const saved = await call('POST', '/api/me/addresses', {
      token,
      body: { label: 'Home', address: loc.address, lat: loc.lat, lng: loc.lng, is_default: true },
    });
    expect(saved.status).toBe(201);
    expect(saved.body.addresses[0]).toMatchObject({
      address: loc.address,
      lat: loc.lat,
      lng: loc.lng,
      is_default: true,
    });

    // availability is computed from the located point
    const cat = await call('GET', `/api/catalog?lat=${loc.lat}&lng=${loc.lng}`);
    const pasta = cat.body.restaurants.find((r: { slug: string }) => r.slug === 'pasta-piazza');
    expect(pasta.serviceable).toBe(true);
    const item = cat.body.items.find(
      (i: { restaurant_id: string; slug: string }) => i.restaurant_id === pasta.id && i.slug === 'margherita',
    );

    const order = await call('POST', '/api/checkout/orders', {
      token,
      headers: { 'Idempotency-Key': `manual-${crypto.randomUUID()}` },
      body: {
        restaurant_id: pasta.id,
        items: [{ menu_item_id: item.id, quantity: 1, options: { size: ['regular'], crust: ['classic'] } }],
        address: { label: 'Home', address: loc.address, lat: loc.lat, lng: loc.lng },
        contact: { name: 'Manual Address', phone: '98765 43210' },
      },
    });
    expect(order.status, JSON.stringify(order.body)).toBe(201);
    expect(order.body.order.delivery).toEqual({ lat: loc.lat, lng: loc.lng, address: loc.address });

    // a located address far outside the delivery area is refused honestly at checkout
    const far = await call('POST', '/api/checkout/quote', {
      token,
      body: {
        restaurant_id: pasta.id,
        items: [{ menu_item_id: item.id, quantity: 1, options: { size: ['regular'], crust: ['classic'] } }],
      },
    });
    expect(far.status).toBe(200);
    const mumbai = await call('POST', '/api/checkout/orders', {
      token,
      headers: { 'Idempotency-Key': `manual-${crypto.randomUUID()}` },
      body: {
        restaurant_id: pasta.id,
        items: [{ menu_item_id: item.id, quantity: 1, options: { size: ['regular'], crust: ['classic'] } }],
        address: {
          label: 'Work',
          address: formatAddress({ ...FORM, city: 'Mumbai', pin: '400001' }),
          lat: 18.9388,
          lng: 72.8354,
        },
        contact: { name: 'Manual Address', phone: '98765 43210' },
      },
    });
    expect(mumbai.status).toBe(422);
    expect(mumbai.body.error.code).toBe('OUT_OF_DELIVERY_AREA');
  });
});

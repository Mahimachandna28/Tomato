import { z } from 'zod';
import { AppError } from '../http/errors';

/**
 * Address lookup for manually entered delivery addresses.
 *
 * Uses OpenStreetMap Nominatim (https://nominatim.org), restricted to India.
 * Usage policy (https://operations.osmfoundation.org/policies/nominatim/):
 * an identifying User-Agent, attribution, and light traffic. Results are cached,
 * and the endpoint is rate limited per IP.
 *
 * The result always comes from the customer's own address. Nothing is ever
 * substituted: if the address cannot be found, the caller gets ADDRESS_NOT_FOUND.
 */

const PIN = /^[1-9][0-9]{5}$/;

export const GeocodeSchema = z.object({
  house: z.string().trim().min(1, 'enter your house, flat or building number').max(80),
  street: z.string().trim().min(2, 'enter your street, area or locality').max(120),
  landmark: z
    .string()
    .trim()
    .max(120)
    .optional()
    .transform((v) => v || undefined),
  city: z.string().trim().min(2, 'enter your city').max(60),
  pin: z.string().trim().regex(PIN, 'enter a valid 6-digit Indian PIN code'),
});
export type GeocodeInput = z.infer<typeof GeocodeSchema>;

/** How precisely the address was located. */
export type Precision = 'street' | 'locality' | 'postcode';

export interface GeocodeResult {
  lat: number;
  lng: number;
  precision: Precision;
  /** The place OpenStreetMap matched, for the customer to confirm. */
  matched: string;
  /** The customer's address as one line (stored with saved addresses and orders). */
  address: string;
  attribution: string;
}

export const ATTRIBUTION = '© OpenStreetMap contributors';
const ENDPOINT = 'https://nominatim.openstreetmap.org/search';

/** One line, in the customer's own words: "Flat 12, Green Park Main Road, near Metro Gate 2, New Delhi 110016". */
export function formatAddress(a: GeocodeInput): string {
  return `${a.house}, ${a.street}${a.landmark ? `, near ${a.landmark}` : ''}, ${a.city} ${a.pin}`;
}

type FetchFn = (url: string, init: RequestInit) => Promise<Response>;
/** Tests inject a scripted Nominatim. */
let override: FetchFn | undefined;
export function setGeocodeFetchOverride(f: FetchFn | undefined): void {
  override = f;
}

interface NominatimHit {
  lat: string;
  lon: string;
  display_name: string;
  addresstype?: string;
  type?: string;
  address?: { postcode?: string };
}

const STREET = new Set(['road', 'house', 'building', 'residential', 'street', 'pedestrian', 'service', 'amenity']);
const LOCALITY = new Set([
  'suburb',
  'neighbourhood',
  'quarter',
  'locality',
  'village',
  'hamlet',
  'city_block',
  'isolated_dwelling',
  'commercial',
  'retail',
  'place',
]);

function precisionOf(hit: NominatimHit, fallback: Precision): Precision | null {
  const t = hit.addresstype ?? hit.type ?? '';
  if (STREET.has(t)) return 'street';
  if (LOCALITY.has(t)) return 'locality';
  if (t === 'postcode') return 'postcode';
  // a whole city, district or state is too coarse to deliver to
  if (['city', 'town', 'county', 'state_district', 'state', 'country', 'municipality'].includes(t)) return null;
  return fallback;
}

/** A hit only counts if it does not contradict the PIN code the customer typed. */
function pinMatches(hit: NominatimHit, pin: string): boolean {
  const pc = hit.address?.postcode?.replace(/\s/g, '');
  return !pc || pc === pin;
}

async function search(params: Record<string, string>, userAgent: string): Promise<NominatimHit[]> {
  const url = `${ENDPOINT}?${new URLSearchParams({
    format: 'jsonv2',
    addressdetails: '1',
    limit: '3',
    countrycodes: 'in',
    ...params,
  })}`;
  const init: RequestInit = {
    headers: { 'User-Agent': userAgent, 'Accept-Language': 'en', Accept: 'application/json' },
    signal: AbortSignal.timeout(6000),
  };
  let res: Response;
  try {
    res = await (override ?? ((u, i) => fetch(u, i)))(url, init);
  } catch {
    throw new AppError(503, 'GEOCODER_UNAVAILABLE', 'Address lookup is unavailable right now; please try again');
  }
  if (!res.ok)
    throw new AppError(503, 'GEOCODER_UNAVAILABLE', 'Address lookup is unavailable right now; please try again');
  const body = (await res.json().catch(() => [])) as unknown;
  return Array.isArray(body) ? (body as NominatimHit[]) : [];
}

async function cached(key: string, compute: () => Promise<GeocodeResult>): Promise<GeocodeResult> {
  let cache: Cache | undefined;
  try {
    cache = (globalThis as unknown as { caches?: { default?: Cache } }).caches?.default;
  } catch {
    cache = undefined;
  }
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(key));
  const id = [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, '0')).join('');
  const req = new Request(`https://geocode.cache.tomato/v1/${id}`);
  if (cache && !override) {
    const hit = await cache.match(req).catch(() => undefined);
    if (hit) return (await hit.json()) as GeocodeResult;
  }
  const result = await compute();
  if (cache && !override) {
    await cache
      .put(req, new Response(JSON.stringify(result), { headers: { 'Cache-Control': 'public, max-age=604800' } }))
      .catch(() => undefined);
  }
  return result;
}

/**
 * Locates the address. Tries, in order: the street with city and PIN, the
 * street and locality as free text, then the PIN code area. Every step must
 * agree with the PIN code typed. Throws ADDRESS_NOT_FOUND when nothing matches.
 */
export async function geocode(input: GeocodeInput, origin: string): Promise<GeocodeResult> {
  const address = formatAddress(input);
  const userAgent = `TOMATO-Live/1.0 (food delivery demo; ${origin})`;
  // the location depends on street, city and PIN only; house and landmark stay in the address line
  const key = JSON.stringify([input.street, input.city, input.pin].map((s) => s.toLowerCase()));
  const found = await cached(key, async () => {
    const attempts: { params: Record<string, string>; fallback: Precision }[] = [
      { params: { street: input.street, city: input.city, postalcode: input.pin }, fallback: 'street' },
      { params: { q: `${input.street}, ${input.city} ${input.pin}` }, fallback: 'locality' },
      { params: { postalcode: input.pin, country: 'India' }, fallback: 'postcode' },
    ];
    for (const a of attempts) {
      const hits = await search(a.params, userAgent);
      for (const hit of hits) {
        const precision = precisionOf(hit, a.fallback);
        const lat = Number(hit.lat);
        const lng = Number(hit.lon);
        if (!precision || !pinMatches(hit, input.pin) || !Number.isFinite(lat) || !Number.isFinite(lng)) continue;
        // the PIN-code step is always reported as PIN-code precision
        const p: Precision = a.fallback === 'postcode' ? 'postcode' : precision;
        return { lat, lng, precision: p, matched: hit.display_name, address, attribution: ATTRIBUTION };
      }
    }
    throw AppError.unprocessable(
      'We could not find this address on the map. Please check the street, city and PIN code.',
      'ADDRESS_NOT_FOUND',
    );
  });
  return { ...found, address };
}

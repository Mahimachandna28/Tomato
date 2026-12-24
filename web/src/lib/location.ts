import { CITIES } from '../../../cloudflare/src/catalog/india/cities';
import { createStore } from './store';
import type { LatLng } from './types';

/** A popular delivery area (locality) in one of the demo cities. */
export interface Locality extends LatLng {
  id: string;
  name: string;
  area: string;
}

export interface AreaCity {
  slug: string;
  name: string;
  state: string;
  areas: Locality[];
}

/** Cities and localities with demo restaurants (same list the server seeds from). */
export const AREA_CITIES: AreaCity[] = CITIES.map((c) => ({
  slug: c.slug,
  name: c.name,
  state: c.state,
  areas: c.localities.map((l) => ({ id: `${c.slug}:${l.slug}`, name: l.name, area: c.name, lat: l.lat, lng: l.lng })),
}));

export const LOCALITIES: Locality[] = AREA_CITIES.flatMap((c) => c.areas);

function km(a: LatLng, b: LatLng): number {
  const rad = Math.PI / 180;
  const h =
    Math.sin(((b.lat - a.lat) * rad) / 2) ** 2 +
    Math.cos(a.lat * rad) * Math.cos(b.lat * rad) * Math.sin(((b.lng - a.lng) * rad) / 2) ** 2;
  return 2 * 6371 * Math.asin(Math.sqrt(h));
}

/** The demo city nearest to a point (the picker opens on it). */
export function nearestAreaCity(p: LatLng): AreaCity {
  let best = AREA_CITIES[0]!;
  let bestKm = Infinity;
  for (const c of AREA_CITIES) {
    for (const a of c.areas) {
      const d = km(p, a);
      if (d < bestKm) [best, bestKm] = [c, d];
    }
  }
  return best;
}

/** A delivery address typed by the customer (the "Enter address manually" form). */
export interface ManualAddress {
  house: string;
  street: string;
  landmark?: string;
  city: string;
  pin: string;
}

/** How precisely a typed address was located on the map (see POST /api/geocode). */
export type Precision = 'street' | 'locality' | 'postcode';

export interface DeliveryPoint extends LatLng {
  label: string;
  detail: string;
  /** locality: a popular area; gps: the device location; manual: typed and located; saved: from the account. */
  source: 'locality' | 'gps' | 'saved' | 'manual';
  /** Full one-line address (manual and saved points), used at checkout. */
  address?: string;
  /** The typed fields, so the form can be edited later (manual points). */
  manual?: ManualAddress;
  precision?: Precision;
  /** The saved address this point came from, when it is stored on the customer's account. */
  addressId?: string;
}

/** Indian PIN codes: six digits, not starting with 0. */
export const PIN_RE = /^[1-9][0-9]{5}$/;

/** "Flat 12, Barakhamba Road, near Metro Gate 3, New Delhi 110001" (same format as the server). */
export function formatManual(a: ManualAddress): string {
  return `${a.house}, ${a.street}${a.landmark ? `, near ${a.landmark}` : ''}, ${a.city} ${a.pin}`;
}

/** Areas and device locations persist on this device; typed or saved addresses
 *  are personal data and stay in this browser session only (the account keeps
 *  them for signed-in customers). */
const KEY = 'tomato.location';
const SESSION_KEY = 'tomato.location.session';
const personal = (p: DeliveryPoint) => p.source === 'manual' || p.source === 'saved';
const fallback: DeliveryPoint = {
  label: 'Connaught Place',
  detail: 'Delhi NCR',
  lat: 28.6315,
  lng: 77.2167,
  source: 'locality',
};

function valid(v: DeliveryPoint | null): v is DeliveryPoint {
  return !!v && Number.isFinite(v.lat) && Number.isFinite(v.lng) && typeof v.label === 'string';
}

function parse(raw: string | null): DeliveryPoint | null {
  try {
    const v = JSON.parse(raw ?? 'null') as DeliveryPoint | null;
    return valid(v) ? v : null;
  } catch {
    return null;
  }
}

/** The last non-personal point (popular area or device location) on this device. */
export function devicePoint(): DeliveryPoint {
  const v = parse(localStorage.getItem(KEY));
  return v && !personal(v) ? v : fallback;
}

function read(): DeliveryPoint {
  let s: DeliveryPoint | null = null;
  try {
    s = parse(sessionStorage.getItem(SESSION_KEY));
  } catch {
    s = null;
  }
  return s ?? devicePoint();
}

export const deliveryPoint = createStore<DeliveryPoint>(read());

/** Opens the delivery-location picker in the header (e.g. from an empty state). */
export const locationPicker = createStore<boolean>(false);
deliveryPoint.subscribe((v) => {
  try {
    if (personal(v)) {
      sessionStorage.setItem(SESSION_KEY, JSON.stringify(v));
    } else {
      sessionStorage.removeItem(SESSION_KEY);
      localStorage.setItem(KEY, JSON.stringify(v));
    }
  } catch {
    // storage unavailable (private mode): the point still applies to this page
  }
});

/** Browser geolocation as a promise (requires the user's permission). */
export function currentPosition(): Promise<LatLng> {
  return new Promise((resolve, reject) => {
    if (!('geolocation' in navigator)) return reject(new Error('Location is not available in this browser'));
    navigator.geolocation.getCurrentPosition(
      (p) => resolve({ lat: Number(p.coords.latitude.toFixed(6)), lng: Number(p.coords.longitude.toFixed(6)) }),
      (e) => reject(new Error(e.code === 1 ? 'Location permission was denied' : 'Could not get your location')),
      { enableHighAccuracy: true, timeout: 10_000, maximumAge: 60_000 },
    );
  });
}

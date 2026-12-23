import { createStore } from './store';
import type { LatLng } from './types';

/** Delivery areas served by the demo restaurants (central Delhi). */
export interface Locality extends LatLng {
  id: string;
  name: string;
  area: string;
}

export const LOCALITIES: Locality[] = [
  { id: 'cp', name: 'Connaught Place', area: 'New Delhi', lat: 28.6315, lng: 77.2167 },
  { id: 'janpath', name: 'Janpath', area: 'New Delhi', lat: 28.6239, lng: 77.2186 },
  { id: 'mandi-house', name: 'Mandi House', area: 'New Delhi', lat: 28.6256, lng: 77.2342 },
  { id: 'karol-bagh', name: 'Karol Bagh', area: 'Central Delhi', lat: 28.6519, lng: 77.1909 },
  { id: 'paharganj', name: 'Paharganj', area: 'Central Delhi', lat: 28.6448, lng: 77.2135 },
  { id: 'daryaganj', name: 'Daryaganj', area: 'Central Delhi', lat: 28.6462, lng: 77.2414 },
  { id: 'khan-market', name: 'Khan Market', area: 'New Delhi', lat: 28.6003, lng: 77.227 },
  { id: 'lodhi', name: 'Lodhi Colony', area: 'South Delhi', lat: 28.5882, lng: 77.2215 },
  { id: 'chanakyapuri', name: 'Chanakyapuri', area: 'New Delhi', lat: 28.5961, lng: 77.1885 },
  { id: 'hauz-khas', name: 'Hauz Khas', area: 'South Delhi', lat: 28.5494, lng: 77.2001 },
  { id: 'lajpat', name: 'Lajpat Nagar', area: 'South Delhi', lat: 28.5677, lng: 77.2433 },
  { id: 'rajouri', name: 'Rajouri Garden', area: 'West Delhi', lat: 28.6415, lng: 77.1209 },
];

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
  detail: 'New Delhi',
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

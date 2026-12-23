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

export interface DeliveryPoint extends LatLng {
  label: string;
  detail: string;
  source: 'locality' | 'gps' | 'saved';
}

const KEY = 'tomato.location';
const fallback: DeliveryPoint = {
  label: 'Connaught Place',
  detail: 'New Delhi',
  lat: 28.6315,
  lng: 77.2167,
  source: 'locality',
};

function read(): DeliveryPoint {
  try {
    const v = JSON.parse(localStorage.getItem(KEY) ?? 'null') as DeliveryPoint | null;
    return v && Number.isFinite(v.lat) && Number.isFinite(v.lng) ? v : fallback;
  } catch {
    return fallback;
  }
}

export const deliveryPoint = createStore<DeliveryPoint>(read());
deliveryPoint.subscribe((v) => localStorage.setItem(KEY, JSON.stringify(v)));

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

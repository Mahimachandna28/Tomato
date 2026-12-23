import { api, session } from './api';
import { deliveryPoint, devicePoint, type DeliveryPoint, type ManualAddress, type Precision } from './location';
import type { Address } from './types';

/** POST /api/geocode result: where the typed address is, and how precisely. */
export interface GeocodeResult {
  lat: number;
  lng: number;
  precision: Precision;
  matched: string;
  address: string;
  attribution: string;
}

export const isCustomer = (): boolean => session.get()?.user.role === 'customer';

/** Looks the typed address up on the map (no browser location permission needed). */
export function locate(a: ManualAddress): Promise<GeocodeResult> {
  return api<GeocodeResult>('POST', '/api/geocode', a, { auth: false });
}

const same = (a: Address, address: string, lat: number, lng: number) =>
  a.address === address && Math.abs(a.lat - lat) < 1e-6 && Math.abs(a.lng - lng) < 1e-6;

/**
 * Saves the address on the signed-in customer's account as their default and
 * returns its id. An identical saved address is reused, not duplicated.
 */
export async function saveToAccount(address: string, lat: number, lng: number, label = 'Home'): Promise<string> {
  const list = (await api<{ addresses: Address[] }>('GET', '/api/me/addresses')).addresses;
  const existing = list.find((a) => same(a, address, lat, lng));
  if (existing) {
    if (!existing.is_default) await api('POST', `/api/me/addresses/${existing.id}/default`);
    return existing.id;
  }
  const saved = await api<{ addresses: Address[] }>('POST', '/api/me/addresses', {
    label,
    address,
    lat,
    lng,
    is_default: true,
  });
  return saved.addresses.find((a) => same(a, address, lat, lng))!.id;
}

export function pointFromManual(a: ManualAddress, g: GeocodeResult, addressId?: string): DeliveryPoint {
  return {
    lat: g.lat,
    lng: g.lng,
    label: `${a.house}, ${a.street}`,
    detail: `${a.city} ${a.pin}`,
    source: 'manual',
    address: g.address,
    manual: a,
    precision: g.precision,
    addressId,
  };
}

export function pointFromSaved(a: Address): DeliveryPoint {
  return {
    lat: a.lat,
    lng: a.lng,
    label: a.label,
    detail: a.address,
    source: 'saved',
    address: a.address,
    addressId: a.id,
  };
}

const SYNCED = 'tomato.location.synced';

/**
 * Keeps the delivery location in step with the account:
 * - a guest who typed an address and then signs in as a customer gets it saved
 *   on their account (once, without duplicates);
 * - a signed-in customer who has not picked a location in this browser session
 *   starts from their default saved address;
 * - signing out drops account addresses from this device.
 */
export function startAddressSync(): void {
  let lastUser: string | null | undefined;
  const sync = async () => {
    const s = session.get();
    const userId = s?.user.id ?? null;
    if (userId === lastUser) return;
    lastUser = userId;
    const p = deliveryPoint.get();
    if (!s) {
      sessionStorage.removeItem(SYNCED);
      if (p.addressId) deliveryPoint.set(devicePoint());
      return;
    }
    if (s.user.role !== 'customer') return;
    try {
      if (p.source === 'manual' && p.address && !p.addressId) {
        const id = await saveToAccount(p.address, p.lat, p.lng);
        deliveryPoint.set({ ...deliveryPoint.get(), addressId: id });
      } else if (p.source !== 'manual' && p.source !== 'saved' && !sessionStorage.getItem(SYNCED)) {
        const list = (await api<{ addresses: Address[] }>('GET', '/api/me/addresses')).addresses;
        const def = list.find((a) => a.is_default);
        if (def) deliveryPoint.set(pointFromSaved(def));
      }
      sessionStorage.setItem(SYNCED, '1');
    } catch {
      // offline or signed out meanwhile: keep the current location
    }
  };
  session.subscribe(() => void sync());
  void sync();
}

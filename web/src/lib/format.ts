const inr = new Intl.NumberFormat('en-IN', { style: 'currency', currency: 'INR', maximumFractionDigits: 0 });

/** Whole rupees, e.g. ₹1,249. */
export const rupees = (n: number) => inr.format(n);

export function timeAgo(iso: string | null | undefined): string {
  if (!iso) return '';
  const s = Math.round((Date.now() - new Date(iso).getTime()) / 1000);
  if (s < 45) return 'just now';
  if (s < 3600) return `${Math.round(s / 60)} min ago`;
  if (s < 86400) return `${Math.round(s / 3600)} h ago`;
  return new Date(iso).toLocaleDateString('en-IN', { day: 'numeric', month: 'short' });
}

export const clock = (iso: string | null | undefined) =>
  iso ? new Date(iso).toLocaleTimeString('en-IN', { hour: 'numeric', minute: '2-digit' }) : '';

export const dateTime = (iso: string | null | undefined) =>
  iso
    ? new Date(iso).toLocaleString('en-IN', { day: 'numeric', month: 'short', hour: 'numeric', minute: '2-digit' })
    : '';

export const shortId = (id: string) => `#${id.slice(0, 8).toUpperCase()}`;

/** Pexels CDN URL for a catalogue photo key at a given width (free to use, pexels.com/license). */
export function photoUrl(
  photos: Record<string, number>,
  key: string | null | undefined,
  w: number,
  h?: number,
): string | null {
  const id = key ? photos[key] : undefined;
  if (!id) return null;
  const size = h ? `&w=${w}&h=${h}&fit=crop` : `&w=${w}`;
  return `https://images.pexels.com/photos/${id}/pexels-photo-${id}.jpeg?auto=compress&cs=tinysrgb${size}`;
}

export function distanceKm(a: { lat: number; lng: number }, b: { lat: number; lng: number }): number {
  const rad = Math.PI / 180;
  const dLat = (b.lat - a.lat) * rad;
  const dLng = (b.lng - a.lng) * rad;
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(a.lat * rad) * Math.cos(b.lat * rad) * Math.sin(dLng / 2) ** 2;
  return 2 * 6371 * Math.asin(Math.sqrt(h));
}

export const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

/**
 * The coupon code a restaurant's offer line mentions ("… · code TOMATO50"), and
 * whether the offer can be shown: an offer naming a code that is not live
 * (switched off or expired, so absent from the catalogue's coupons) is hidden.
 */
export function offerCode(offer: string | null, live: { code: string }[] | undefined) {
  const code = offer?.match(/\bcode\s+([A-Z0-9]{3,20})\b/)?.[1] ?? null;
  const show = !!offer && (!code || !live || live.some((c) => c.code === code));
  return { code: show ? code : null, show };
}

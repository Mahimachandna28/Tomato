import { useRef } from 'preact/hooks';
import type { LatLng } from '../lib/types';

const W = 640;
const H = 360;
const PAD = 56;

interface Pin extends LatLng {
  kind: 'restaurant' | 'home' | 'rider' | 'other';
  label?: string;
}

const ICON: Record<Pin['kind'], { color: string; glyph: string }> = {
  restaurant: { color: '#E5432F', glyph: '🍽' },
  home: { color: '#1F6FEB', glyph: '⌂' },
  rider: { color: '#16A34A', glyph: '🛵' },
  other: { color: '#7C3AED', glyph: '•' },
};

/**
 * Stylised SVG delivery map: restaurant, drop-off and rider on a city grid.
 * Bounds only grow while mounted, so pins never jump as the rider moves.
 */
export function DeliveryMap({
  pins,
  route = true,
  label = 'Live delivery map',
}: {
  pins: (Pin | null)[];
  route?: boolean;
  label?: string;
}) {
  const bounds = useRef<{ minLat: number; maxLat: number; minLng: number; maxLng: number } | null>(null);
  const real = pins.filter((p): p is Pin => !!p && Number.isFinite(p.lat) && Number.isFinite(p.lng));
  for (const p of real) {
    const b = bounds.current;
    bounds.current = b
      ? {
          minLat: Math.min(b.minLat, p.lat),
          maxLat: Math.max(b.maxLat, p.lat),
          minLng: Math.min(b.minLng, p.lng),
          maxLng: Math.max(b.maxLng, p.lng),
        }
      : { minLat: p.lat, maxLat: p.lat, minLng: p.lng, maxLng: p.lng };
  }
  const b = bounds.current ?? { minLat: 28.62, maxLat: 28.64, minLng: 77.2, maxLng: 77.23 };
  const spanLat = Math.max(b.maxLat - b.minLat, 0.006);
  const spanLng = Math.max(b.maxLng - b.minLng, 0.006);
  const midLat = (b.maxLat + b.minLat) / 2;
  const midLng = (b.maxLng + b.minLng) / 2;
  const scale = Math.min((W - PAD * 2) / spanLng, (H - PAD * 2) / spanLat);
  const xy = (p: LatLng) => ({ x: W / 2 + (p.lng - midLng) * scale, y: H / 2 - (p.lat - midLat) * scale });

  const rest = real.find((p) => p.kind === 'restaurant');
  const home = real.find((p) => p.kind === 'home');
  const rider = real.find((p) => p.kind === 'rider');
  const path = [rider, rest, home].filter(Boolean) as Pin[];

  return (
    <svg class="map" viewBox={`0 0 ${W} ${H}`} role="img" aria-label={label}>
      <rect width={W} height={H} fill="#F3EFEA" />
      <rect x="36" y="238" width="132" height="92" rx="16" fill="#DDEBD6" />
      <rect x="468" y="28" width="140" height="82" rx="16" fill="#DDEBD6" />
      <path d={`M${W - 130} ${H} C ${W - 90} 300, ${W - 20} 286, ${W} 248 L ${W} ${H} Z`} fill="#D3E5F2" />
      {Array.from({ length: 11 }, (_, i) => (
        <line key={`v${i}`} x1={i * 64} y1="0" x2={i * 64} y2={H} stroke="#fff" stroke-width={i % 3 === 0 ? 9 : 5} />
      ))}
      {Array.from({ length: 7 }, (_, i) => (
        <line key={`h${i}`} x1="0" y1={i * 64} x2={W} y2={i * 64} stroke="#fff" stroke-width={i % 3 === 0 ? 9 : 5} />
      ))}
      <path
        d={`M0 ${H * 0.72} Q ${W * 0.35} ${H * 0.45}, ${W} ${H * 0.18}`}
        stroke="#FBE3B5"
        stroke-width="12"
        fill="none"
      />
      {route && path.length > 1 && (
        <polyline
          points={path.map((p) => `${xy(p).x},${xy(p).y}`).join(' ')}
          fill="none"
          stroke="#E5432F"
          stroke-width="4"
          stroke-dasharray="10 8"
          stroke-linecap="round"
          opacity=".75"
        />
      )}
      {real.map((p, i) => {
        const { x, y } = xy(p);
        const icon = ICON[p.kind];
        return (
          <g key={`${p.kind}-${i}`} transform={`translate(${x} ${y})`} class={p.kind === 'rider' ? 'pin-rider' : ''}>
            <circle r="23" fill={icon.color} opacity=".16" />
            <circle r="16" fill={icon.color} stroke="#fff" stroke-width="3" />
            <text text-anchor="middle" dominant-baseline="central" font-size="15" fill="#fff">
              {icon.glyph}
            </text>
            {p.label && (
              <text
                y="34"
                text-anchor="middle"
                font-size="12"
                font-weight="700"
                fill="#2B2420"
                stroke="#fff"
                stroke-width="3"
                paint-order="stroke"
              >
                {p.label}
              </text>
            )}
          </g>
        );
      })}
    </svg>
  );
}

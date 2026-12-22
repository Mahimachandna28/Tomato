// Lightweight SVG map: a stylised city grid with restaurant, drop-off and rider
// markers. Pure SVG keeps the app self-contained (strict CSP, no tile servers).
import { h } from './lib.js';

const W = 640;
const H = 380;
const PAD = 54;

function cityBackground() {
  const g = h('svg:g', {});
  g.append(h('svg:rect', { x: 0, y: 0, width: W, height: H, fill: '#eef3ec' }));
  // Parks and water for texture.
  g.append(h('svg:rect', { x: 40, y: 250, width: 120, height: 90, rx: 14, fill: '#d8ecd3' }));
  g.append(h('svg:rect', { x: 470, y: 30, width: 130, height: 80, rx: 14, fill: '#d8ecd3' }));
  g.append(
    h('svg:path', { d: `M${W - 120} ${H} C ${W - 90} 300, ${W - 20} 290, ${W} 250 L ${W} ${H} Z`, fill: '#cfe3f3' }),
  );
  // Street grid.
  for (let x = 0; x <= W; x += 64) {
    g.append(h('svg:line', { x1: x, y1: 0, x2: x, y2: H, stroke: '#ffffff', 'stroke-width': x % 192 === 0 ? 9 : 5 }));
  }
  for (let y = 0; y <= H; y += 64) {
    g.append(h('svg:line', { x1: 0, y1: y, x2: W, y2: y, stroke: '#ffffff', 'stroke-width': y % 192 === 0 ? 9 : 5 }));
  }
  g.append(
    h('svg:path', {
      d: `M0 ${H * 0.72} Q ${W * 0.35} ${H * 0.45}, ${W} ${H * 0.18}`,
      stroke: '#fde9b8',
      'stroke-width': 12,
      fill: 'none',
    }),
  );
  return g;
}

function marker(emoji, color, label) {
  const g = h('svg:g', {});
  g.append(h('svg:circle', { r: 21, fill: color, opacity: 0.18 }));
  g.append(h('svg:circle', { r: 15, fill: color, stroke: '#fff', 'stroke-width': 3 }));
  g.append(h('svg:text', { 'text-anchor': 'middle', 'dominant-baseline': 'central', 'font-size': 14 }, emoji));
  if (label) {
    const t = h(
      'svg:text',
      {
        y: 32,
        'text-anchor': 'middle',
        'font-size': 12,
        'font-weight': 700,
        fill: '#333',
        stroke: '#fff',
        'stroke-width': 3,
        'paint-order': 'stroke',
      },
      label,
    );
    g.append(t);
  }
  return g;
}

/**
 * createMap() → { el, update({ restaurant, home, rider, riderLabel, extraRiders }) }
 * Points are { lat, lng }. Bounds only grow, so markers never jump around.
 */
export function createMap({ height = 320 } = {}) {
  const svg = h('svg:svg', { viewBox: `0 0 ${W} ${H}`, class: 'map', role: 'img', 'aria-label': 'Live delivery map' });
  svg.style.maxHeight = `${height}px`;
  svg.append(cityBackground());
  const routeLayer = h('svg:g', {});
  const pinLayer = h('svg:g', {});
  svg.append(routeLayer, pinLayer);

  let bounds = null;
  const pins = new Map();

  function extend(points) {
    for (const p of points) {
      if (!p) continue;
      if (!bounds) bounds = { minLat: p.lat, maxLat: p.lat, minLng: p.lng, maxLng: p.lng };
      bounds.minLat = Math.min(bounds.minLat, p.lat);
      bounds.maxLat = Math.max(bounds.maxLat, p.lat);
      bounds.minLng = Math.min(bounds.minLng, p.lng);
      bounds.maxLng = Math.max(bounds.maxLng, p.lng);
    }
  }

  function project(p) {
    const b = bounds;
    // Keep a minimum span (~600 m) and preserve aspect ratio.
    const midLat = (b.minLat + b.maxLat) / 2;
    const midLng = (b.minLng + b.maxLng) / 2;
    const cos = Math.cos((midLat * Math.PI) / 180);
    let spanLat = Math.max(b.maxLat - b.minLat, 0.006);
    let spanLng = Math.max((b.maxLng - b.minLng) * cos, 0.006);
    const innerW = W - PAD * 2;
    const innerH = H - PAD * 2;
    if (spanLng / spanLat > innerW / innerH) spanLat = (spanLng * innerH) / innerW;
    else spanLng = (spanLat * innerW) / innerH;
    const x = W / 2 + (((p.lng - midLng) * cos) / spanLng) * innerW;
    const y = H / 2 - ((p.lat - midLat) / spanLat) * innerH;
    return { x, y };
  }

  function place(key, point, make) {
    let pin = pins.get(key);
    if (!point) {
      if (pin) {
        pin.remove();
        pins.delete(key);
      }
      return null;
    }
    if (!pin) {
      pin = make();
      pins.set(key, pin);
      pinLayer.append(pin);
    }
    const { x, y } = project(point);
    pin.setAttribute('transform', `translate(${x.toFixed(1)} ${y.toFixed(1)})`);
    return { x, y };
  }

  function update({ restaurant, home, rider, riderLabel = 'Rider', riderTarget, extraRiders = [] }) {
    extend([restaurant, home, rider, ...extraRiders]);
    if (!bounds) return;
    routeLayer.replaceChildren();
    const r = restaurant ? project(restaurant) : null;
    const d = home ? project(home) : null;
    if (r && d) {
      routeLayer.append(
        h('svg:line', {
          x1: r.x,
          y1: r.y,
          x2: d.x,
          y2: d.y,
          stroke: '#e23b2e',
          'stroke-width': 4,
          'stroke-dasharray': '2 9',
          'stroke-linecap': 'round',
          opacity: 0.7,
        }),
      );
    }
    if (rider && riderTarget) {
      const a = project(rider);
      const b = project(riderTarget);
      routeLayer.append(
        h('svg:line', {
          x1: a.x,
          y1: a.y,
          x2: b.x,
          y2: b.y,
          stroke: '#24963f',
          'stroke-width': 3,
          'stroke-dasharray': '6 6',
          opacity: 0.8,
        }),
      );
    }
    place('restaurant', restaurant, () => marker('🍽️', '#e23b2e', 'Restaurant'));
    place('home', home, () => marker('🏠', '#1c1c1c', 'Drop-off'));
    extraRiders.forEach((p, i) => place(`x${i}`, p, () => marker('🛵', '#9aa59a')));
    for (const key of [...pins.keys()]) {
      if (key.startsWith('x') && Number(key.slice(1)) >= extraRiders.length) place(key, null);
    }
    const riderPin = place('rider', rider, () => {
      const m = marker('🛵', '#24963f', riderLabel);
      m.setAttribute('class', 'rider-g');
      return m;
    });
    if (riderPin) pinLayer.append(pins.get('rider')); // keep the rider on top
  }

  return { el: svg, update };
}

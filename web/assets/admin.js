import { api, apiUrl, ago, every, h, mount, rupees, shortId, statusBadge } from './lib.js';
import { createMap } from './map.js';

const CENTER = { lat: 28.6139, lng: 77.209 };
const STATUSES = ['PLACED', 'ACCEPTED', 'READY', 'PICKED_UP', 'DELIVERED', 'CANCELLED'];

export async function adminConsole(page) {
  const stats = h('div', { class: 'stats' });
  const ordersBox = h('div', {});
  const ridersBox = h('div', {});
  const delaysBox = h('div', {});
  const health = h('div', { class: 'row wrap' });
  const map = createMap({ height: 280 });

  async function loadOrders() {
    const { orders } = await api('GET', '/api/orders?limit=100');
    const count = (s) => orders.filter((o) => o.status === s).length;
    const waiting = orders.filter((o) => o.status === 'READY' && !o.rider_id).length;
    mount(
      stats,
      STATUSES.map((s) =>
        h('div', { class: 'stat' }, h('div', { class: 'k' }, s.replace('_', ' ')), h('div', { class: 'v' }, count(s))),
      ),
      h('div', { class: 'stat' }, h('div', { class: 'k' }, 'Ready, no rider'), h('div', { class: 'v' }, waiting)),
    );
    mount(
      ordersBox,
      orders.length
        ? h(
            'table',
            { class: 'tbl' },
            h(
              'tr',
              {},
              ['Order', 'Restaurant', 'Total', 'Payment', 'Dispatch', 'Rider', 'Status', 'Placed', ''].map((t) =>
                h('th', {}, t),
              ),
            ),
            orders
              .slice(0, 25)
              .map((o) =>
                h(
                  'tr',
                  {},
                  h('td', { class: 'mono' }, shortId(o.id)),
                  h('td', {}, o.restaurant?.name ?? ''),
                  h('td', {}, rupees(o.total)),
                  h(
                    'td',
                    {},
                    h(
                      'span',
                      { class: `badge ${o.payment_status === 'SUCCEEDED' ? 'green' : 'amber'}` },
                      o.payment_status,
                    ),
                  ),
                  h('td', { class: 'small' }, o.dispatch_status),
                  h('td', {}, o.rider?.name ?? '–'),
                  h('td', {}, statusBadge(o.status)),
                  h('td', { class: 'muted small' }, ago(o.created_at)),
                  h('td', {}, h('a', { href: `#/order/${o.id}` }, 'Track')),
                ),
              ),
          )
        : h('div', { class: 'empty' }, 'No orders yet.'),
    );
  }

  async function loadRiders() {
    const { riders } = await api(
      'GET',
      `/api/riders/nearby?lat=${CENTER.lat}&lng=${CENTER.lng}&radius_km=25&limit=100`,
    );
    const pts = await Promise.all(
      riders.slice(0, 30).map((r) => api('GET', `/api/riders/${r.rider_id}`).catch(() => null)),
    );
    map.update({
      extraRiders: pts.filter((p) => p?.location).map((p) => p.location),
      restaurant: null,
      home: null,
      rider: null,
    });
    mount(
      ridersBox,
      riders.length
        ? h(
            'table',
            { class: 'tbl' },
            h('tr', {}, h('th', {}, 'Rider'), h('th', {}, 'Load'), h('th', {}, 'From centre'), h('th', {}, 'Last GPS')),
            riders
              .slice(0, 12)
              .map((r, i) =>
                h(
                  'tr',
                  {},
                  h('td', {}, pts[i]?.name ?? shortId(r.rider_id)),
                  h('td', {}, pts[i] ? `${pts[i].active_count}/${pts[i].capacity}` : '–'),
                  h('td', {}, `${r.distance_km.toFixed(2)} km`),
                  h('td', { class: 'muted small' }, ago(r.last_seen_at)),
                ),
              ),
          )
        : h('div', { class: 'empty small' }, 'No riders online. Sign in as a rider and go online.'),
    );
  }

  async function loadDelays() {
    const res = await api('GET', '/api/support/delays?limit=10');
    mount(
      delaysBox,
      res.by_reason?.length
        ? h(
            'div',
            { class: 'row wrap' },
            res.by_reason.map((r) => h('span', { class: 'badge red' }, `${r.primary_reason} · ${r.count}`)),
          )
        : null,
      res.recent?.length
        ? h(
            'table',
            { class: 'tbl' },
            h('tr', {}, h('th', {}, 'Order'), h('th', {}, 'Reason'), h('th', {}, 'Late by'), h('th', {}, 'When')),
            res.recent.map((c) =>
              h(
                'tr',
                {},
                h('td', { class: 'mono' }, shortId(c.order_id)),
                h('td', {}, c.primary_reason),
                h('td', {}, c.is_late ? `${c.minutes_late} min` : 'on time'),
                h('td', { class: 'muted small' }, ago(c.created_at)),
              ),
            ),
          )
        : h('div', { class: 'empty small' }, 'Delay checks made by the support assistant are stored here.'),
    );
  }

  async function loadHealth() {
    const res = await fetch(apiUrl('/ready'));
    const body = await res.json().catch(() => ({}));
    mount(
      health,
      Object.entries(body.checks ?? {}).map(([k, v]) =>
        h('span', { class: `badge ${v === 'ok' ? 'green' : 'red'}` }, h('span', { class: 'dot' }), `${k}: ${v}`),
      ),
      h('a', { class: 'btn ghost sm', href: apiUrl('/docs/'), target: '_blank', rel: 'noopener' }, 'Swagger /docs'),
      h(
        'a',
        { class: 'btn ghost sm', href: apiUrl('/metrics'), target: '_blank', rel: 'noopener' },
        'Prometheus /metrics',
      ),
    );
  }

  mount(
    page,
    h('div', { class: 'row between' }, h('h2', { class: 'section-title' }, 'Operations'), health),
    stats,
    h(
      'div',
      { class: 'grid-2' },
      h('div', { class: 'card' }, h('h3', {}, 'Latest orders'), ordersBox),
      h(
        'div',
        { class: 'stack' },
        h('div', { class: 'card' }, h('h3', {}, 'Riders online'), map.el, h('div', {}, ridersBox)),
        h('div', { class: 'card' }, h('h3', {}, 'Delay classifications'), delaysBox),
      ),
    ),
  );
  every(3000, loadOrders, page);
  every(4000, loadRiders, page);
  every(10000, loadDelays, page);
  every(10000, loadHealth, page);
}

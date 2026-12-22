import { api, ApiError, distanceKm, every, h, mount, rupees, shortId, statusBadge, toast, toastError } from './lib.js';
import { createMap } from './map.js';

const CENTER = { lat: 28.6139, lng: 77.209 };
const SPEEDS = [
  { id: 'real', label: 'Realistic (25 km/h)', kmph: 25 },
  { id: 'demo', label: 'Demo (90 km/h)', kmph: 90 },
  { id: 'turbo', label: 'Turbo (180 km/h)', kmph: 180 },
];
const PING_MS = 5000; // challenge: rider location every 5 s
const ARRIVED_KM = 0.03;

function store(riderId) {
  const k = (n) => `tomato.rider.${riderId}.${n}`;
  return {
    get: (n, d) => {
      try {
        return JSON.parse(localStorage.getItem(k(n)) ?? 'null') ?? d;
      } catch {
        return d;
      }
    },
    set: (n, v) => localStorage.setItem(k(n), JSON.stringify(v)),
  };
}

function step(from, to, km) {
  const d = distanceKm(from, to);
  if (d <= km || d === 0) return { ...to };
  const f = km / d;
  return { lat: from.lat + (to.lat - from.lat) * f, lng: from.lng + (to.lng - from.lng) * f };
}

function bearing(a, b) {
  const y = Math.sin(((b.lng - a.lng) * Math.PI) / 180) * Math.cos((b.lat * Math.PI) / 180);
  const x =
    Math.cos((a.lat * Math.PI) / 180) * Math.sin((b.lat * Math.PI) / 180) -
    Math.sin((a.lat * Math.PI) / 180) * Math.cos((b.lat * Math.PI) / 180) * Math.cos(((b.lng - a.lng) * Math.PI) / 180);
  return ((Math.atan2(y, x) * 180) / Math.PI + 360) % 360;
}

export async function riderApp(page, user) {
  const riderId = user.actor_id;
  const st = store(riderId);
  let online = st.get('online', false);
  let speedId = st.get('speed', 'demo');
  let pos = st.get('pos', null) ?? {
    lat: CENTER.lat + (Math.random() - 0.5) * 0.012,
    lng: CENTER.lng + (Math.random() - 0.5) * 0.012,
  };
  st.set('pos', pos);

  let profile = await api('GET', `/api/riders/${riderId}`);
  let offers = [];
  let active = [];
  let history = [];
  let lastPingOk = null;

  const map = createMap({ height: 300 });
  const statusCard = h('div', { class: 'card stack' });
  const offersBox = h('div', { class: 'stack' });
  const activeBox = h('div', { class: 'stack' });
  const historyBox = h('div', {});

  const currentTarget = () => {
    const o = active[0];
    if (!o) return null;
    return o.status === 'PICKED_UP'
      ? { kind: 'drop', order: o, point: { lat: o.delivery.lat, lng: o.delivery.lng } }
      : { kind: 'pickup', order: o, point: { lat: o.restaurant.lat, lng: o.restaurant.lng } };
  };

  // ---------------------------------------------------------------- status card
  function renderStatus() {
    const sw = h('button', {
      class: `switch ${online ? 'on' : ''}`,
      role: 'switch',
      'aria-checked': String(online),
      'aria-label': 'Go online',
      onclick: () => {
        online = !online;
        st.set('online', online);
        toast(
          online ? 'You are online. Offers will arrive here.' : 'You are offline. No new offers after 60 s.',
          online ? 'ok' : '',
        );
        renderStatus();
        if (online) void ping();
      },
    });
    const speed = h(
      'select',
      {
        class: 'input',
        'aria-label': 'Simulated speed',
        onchange: (e) => {
          speedId = e.target.value;
          st.set('speed', speedId);
        },
      },
      SPEEDS.map((s) => h('option', { value: s.id, selected: s.id === speedId }, s.label)),
    );
    const serverOnline = profile.status === 'ONLINE';
    mount(
      statusCard,
      h(
        'div',
        { class: 'row between' },
        h(
          'div',
          {},
          h('h3', {}, profile.name),
          h('div', { class: 'muted small' }, `Capacity ${profile.active_count}/${profile.capacity} orders in hand`),
        ),
        h('div', { class: 'row' }, h('b', {}, online ? 'Online' : 'Offline'), sw),
      ),
      h(
        'div',
        { class: 'row wrap' },
        h(
          'span',
          { class: `badge ${serverOnline ? 'green' : ''}` },
          h('span', { class: 'dot' }),
          serverOnline ? 'Dispatch sees you online' : 'Dispatch sees you offline',
        ),
        lastPingOk
          ? h('span', { class: 'badge' }, `GPS sent ${Math.max(0, Math.round((Date.now() - lastPingOk) / 1000))}s ago`)
          : null,
      ),
      h('label', { class: 'field' }, 'Simulated GPS speed', speed),
      h(
        'p',
        { class: 'muted small' },
        'While online, this page sends a GPS ping every 2 s and moves you toward your current pickup or drop-off.',
      ),
    );
  }

  // ---------------------------------------------------------------- offers
  async function accept(o, btn) {
    btn.disabled = true;
    try {
      await api('POST', `/api/riders/${riderId}/offers/${o.offer_id}/accept`, {});
      toast(`Accepted! Head to ${o.pickup.name}.`, 'ok');
      offers = offers.filter((x) => x.offer_id !== o.offer_id);
      await Promise.all([loadOrders(), loadProfile()]);
      renderOffers();
    } catch (e) {
      toast(
        e instanceof ApiError && e.code === 'OFFER_EXPIRED'
          ? 'Too late: the offer expired.'
          : (e.message ?? 'Could not accept'),
        'error',
      );
      await loadOffers();
    }
  }
  async function reject(o, btn) {
    btn.disabled = true;
    try {
      await api('POST', `/api/riders/${riderId}/offers/${o.offer_id}/reject`, { reason: 'Declined in app' });
      toast('Offer declined. It goes to the next rider.');
    } catch (e) {
      toastError(e);
    }
    await loadOffers();
  }

  const timers = new Map();
  const notified = new Set();
  function renderOffers() {
    drawMap();
    timers.clear();
    mount(
      offersBox,
      offers.length
        ? offers.map((o) => {
            const bar = h('div', {});
            const secs = h('b', {});
            timers.set(o.offer_id, { bar, secs, o });
            const dropKm = distanceKm(o.pickup, o.dropoff);
            return h(
              'div',
              { class: 'offer' },
              h('div', { class: 'row between' }, h('b', {}, `New delivery · ${o.pickup.name}`), secs),
              h('div', { class: 'timer' }, bar),
              h(
                'div',
                { class: 'row wrap small' },
                h(
                  'span',
                  { class: 'badge' },
                  `📍 ${o.distance_km !== null ? `${o.distance_km.toFixed(2)} km` : '?'} to pickup`,
                ),
                h('span', { class: 'badge' }, `🏁 ${dropKm.toFixed(1)} km trip`),
                h('span', { class: 'badge' }, `Order ${rupees(o.total)}`),
                o.batch_with_order_id
                  ? h('span', { class: 'badge blue' }, '📦 Batch: same restaurant as your current order')
                  : null,
              ),
              h(
                'div',
                { class: 'row' },
                h('button', { class: 'btn green grow', onclick: (e) => accept(o, e.currentTarget) }, 'Accept'),
                h('button', { class: 'btn ghost', onclick: (e) => reject(o, e.currentTarget) }, 'Decline'),
              ),
            );
          })
        : h(
            'div',
            { class: 'card empty' },
            h('span', { class: 'big' }, online ? '📡' : '😴'),
            online ? 'Waiting for orders near you… Offers last 30 seconds.' : 'Go online to receive delivery offers.',
          ),
    );
    tickTimers();
  }
  function tickTimers() {
    for (const { bar, secs, o } of timers.values()) {
      const left = Math.max(0, o.deadline - Date.now());
      bar.style.width = `${Math.min(100, (left / 30000) * 100)}%`;
      secs.textContent = `${Math.ceil(left / 1000)}s`;
    }
  }

  // ---------------------------------------------------------------- active orders
  async function setStatus(o, status, btn) {
    btn.disabled = true;
    try {
      await api('POST', `/api/orders/${o.id}/status`, { status });
      toast(status === 'PICKED_UP' ? 'Picked up. Head to the customer.' : 'Delivered. Great job! 🎉', 'ok');
      await Promise.all([loadOrders(), loadProfile()]);
    } catch (e) {
      toastError(e);
      btn.disabled = false;
    }
  }

  function renderActive() {
    const target = currentTarget();
    mount(
      activeBox,
      active.length
        ? active.map((o) => {
            const pickupPt = { lat: o.restaurant.lat, lng: o.restaurant.lng };
            const dropPt = { lat: o.delivery.lat, lng: o.delivery.lng };
            const legPt = o.status === 'PICKED_UP' ? dropPt : pickupPt;
            const km = distanceKm(pos, legPt);
            const here = km <= ARRIVED_KM;
            const isCurrent = target?.order.id === o.id;
            return h(
              'div',
              { class: 'ticket' },
              h('div', { class: 'row between' }, h('b', {}, o.restaurant.name), statusBadge(o.status)),
              h(
                'div',
                { class: 'items' },
                `${shortId(o.id)} · ${o.items.map((i) => `${i.quantity}× ${i.name}`).join(', ')}`,
              ),
              h(
                'div',
                { class: 'small' },
                o.status === 'PICKED_UP' ? '🏁 Drop-off ' : '🍽️ Pickup ',
                here ? h('b', {}, 'You have arrived') : `${km.toFixed(2)} km away`,
                isCurrent ? '' : ' (next stop)',
              ),
              o.batch_id ? h('span', { class: 'badge blue' }, '📦 Batched order') : null,
              h(
                'div',
                { class: 'row' },
                o.status === 'READY'
                  ? h(
                      'button',
                      { class: 'btn sm grow', onclick: (e) => setStatus(o, 'PICKED_UP', e.currentTarget) },
                      here ? 'Confirm pickup' : 'Picked up',
                    )
                  : null,
                o.status === 'PICKED_UP'
                  ? h(
                      'button',
                      { class: 'btn sm green grow', onclick: (e) => setStatus(o, 'DELIVERED', e.currentTarget) },
                      here ? 'Confirm delivery' : 'Delivered',
                    )
                  : null,
              ),
            );
          })
        : h('div', { class: 'empty small' }, 'No active deliveries.'),
    );
    mount(
      historyBox,
      history.length
        ? h(
            'table',
            { class: 'tbl' },
            h('tr', {}, h('th', {}, 'Order'), h('th', {}, 'Restaurant'), h('th', {}, 'Value'), h('th', {}, 'Status')),
            history
              .slice(0, 8)
              .map((o) =>
                h(
                  'tr',
                  {},
                  h('td', { class: 'mono' }, shortId(o.id)),
                  h('td', {}, o.restaurant.name),
                  h('td', {}, rupees(o.total)),
                  h('td', {}, statusBadge(o.status)),
                ),
              ),
          )
        : h('div', { class: 'empty small' }, 'Completed deliveries show up here.'),
    );
    drawMap();
  }

  function drawMap() {
    const t = currentTarget();
    const o = t?.order;
    map.update({
      restaurant: o ? { lat: o.restaurant.lat, lng: o.restaurant.lng } : offers[0] ? offers[0].pickup : null,
      home: o ? { lat: o.delivery.lat, lng: o.delivery.lng } : offers[0] ? offers[0].dropoff : null,
      rider: pos,
      riderLabel: 'You',
      riderTarget: t?.point ?? null,
    });
  }

  // ---------------------------------------------------------------- loops
  async function loadProfile() {
    profile = await api('GET', `/api/riders/${riderId}`);
    renderStatus();
  }
  async function loadOffers() {
    const res = await api('GET', `/api/riders/${riderId}/offers`);
    const now = Date.now();
    const next = res.offers.map((o) => ({ ...o, deadline: now + o.expires_in_ms }));
    const changed = next.map((o) => o.offer_id).join() !== offers.map((o) => o.offer_id).join();
    for (const o of next) {
      if (!notified.has(o.offer_id)) {
        notified.add(o.offer_id);
        toast(`🔔 New delivery offer from ${o.pickup.name}`, 'ok');
      }
    }
    offers = next;
    if (changed) renderOffers();
  }
  async function loadOrders() {
    const { orders } = await api('GET', '/api/orders?limit=50');
    active = orders.filter((o) => ['ACCEPTED', 'READY', 'PICKED_UP'].includes(o.status));
    // Picked-up orders first, then pickups: a sensible route for batches.
    active.sort((a, b) => (a.status === 'PICKED_UP' ? -1 : 0) - (b.status === 'PICKED_UP' ? -1 : 0));
    history = orders.filter((o) => ['DELIVERED', 'CANCELLED'].includes(o.status));
    renderActive();
  }

  async function ping() {
    if (!online) return;
    const t = currentTarget();
    const kmph = SPEEDS.find((s) => s.id === speedId)?.kmph ?? 90;
    const prev = pos;
    if (t) pos = step(pos, t.point, (kmph * PING_MS) / 3_600_000);
    else pos = { lat: pos.lat + (Math.random() - 0.5) * 0.0002, lng: pos.lng + (Math.random() - 0.5) * 0.0002 };
    st.set('pos', pos);
    try {
      await api('POST', `/api/riders/${riderId}/location`, {
        lat: Number(pos.lat.toFixed(6)),
        lng: Number(pos.lng.toFixed(6)),
        speed: t ? kmph : 0,
        heading: t ? Math.round(bearing(prev, pos)) : undefined,
        accuracy: 8,
      });
      lastPingOk = Date.now();
    } catch (e) {
      if (e instanceof ApiError && e.status === 429) toast('GPS rate limit reached; slowing down.', 'error');
    }
    renderActive();
  }

  mount(
    page,
    h(
      'div',
      { class: 'grid-2' },
      h(
        'div',
        { class: 'stack' },
        h(
          'div',
          { class: 'card' },
          h(
            'div',
            { class: 'row between' },
            h('h3', {}, 'Your route'),
            h('span', { class: 'muted small' }, 'Green line: where you are heading'),
          ),
          map.el,
        ),
        h('div', { class: 'card' }, h('h3', {}, 'Active deliveries'), activeBox),
        h('div', { class: 'card' }, h('h3', {}, 'Recent deliveries'), historyBox),
      ),
      h('div', { class: 'stack' }, statusCard, h('h3', {}, 'Delivery offers'), offersBox),
    ),
  );
  renderStatus();
  renderOffers();
  await loadOrders();

  every(PING_MS, ping, page);
  every(1500, loadOffers, page);
  every(3000, () => Promise.all([loadOrders(), loadProfile()]), page);
  every(250, async () => tickTimers(), page);
}

import {
  api,
  ApiError,
  ago,
  etaText,
  every,
  h,
  mount,
  onLeave,
  rupees,
  session,
  shortId,
  statusBadge,
  time,
  toast,
  toastError,
  uuid,
  apiUrl,
} from './lib.js';
import { createMap } from './map.js';
import { CATEGORIES, cuisinesFor, menuFor, restaurantLook } from './menu.js';

const TERMINAL = new Set(['DELIVERED', 'CANCELLED']);

// Drop-off presets around Connaught Place, New Delhi (the seed neighbourhood).
const ADDRESSES = [
  { id: 'saved', label: 'Saved address (from your profile)' },
  { id: 'janpath', label: 'Home · 14 Janpath', lat: 28.6205, lng: 77.2188 },
  { id: 'mandi', label: 'Office · Mandi House', lat: 28.6259, lng: 77.2341 },
  { id: 'gole', label: 'Friend · Gole Market', lat: 28.6331, lng: 77.2001 },
];

// ------------------------------------------------------------------ home
export async function customerHome(page) {
  const [{ restaurants }, { orders }] = await Promise.all([
    api('GET', '/api/restaurants'),
    api('GET', '/api/orders?limit=5'),
  ]);
  let category = 'All';
  let query = '';
  const grid = h('div', { class: 'rest-grid' });
  const chips = h('div', { class: 'chips' });

  function render() {
    mount(
      chips,
      CATEGORIES.map((c) =>
        h('button', { class: `chip ${c === category ? 'active' : ''}`, onclick: () => ((category = c), render()) }, c),
      ),
    );
    const q = query.trim().toLowerCase();
    const shown = restaurants.filter((r) => {
      const cuisines = cuisinesFor(r);
      const dishes = menuFor(r).map((d) => d.name.toLowerCase());
      const matchQ = !q || r.name.toLowerCase().includes(q) || dishes.some((d) => d.includes(q));
      return (
        matchQ &&
        (category === 'All' || menuFor(r).some((d) => d.tags.includes(category)) || cuisines.includes(category))
      );
    });
    mount(
      grid,
      shown.length
        ? shown.map((r) => {
            const look = restaurantLook(r);
            return h(
              'a',
              { class: 'rest-card', href: `#/r/${r.id}` },
              h(
                'div',
                { class: `cover ${look.coverClass}` },
                look.emoji,
                h('span', { class: 'tag' }, r.is_open ? `${r.prep_minutes} min prep` : 'Closed now'),
              ),
              h(
                'div',
                { class: 'rest-body' },
                h(
                  'div',
                  { class: 'row between' },
                  h('h3', {}, r.name),
                  r.is_open ? h('span', { class: 'badge green' }, 'Open') : h('span', { class: 'badge' }, 'Closed'),
                ),
                h(
                  'div',
                  { class: 'rest-meta' },
                  h('span', {}, cuisinesFor(r).join(', ')),
                  h('span', {}, `from ${rupees(Math.min(...menuFor(r).map((d) => d.price)))}`),
                ),
                h('div', { class: 'muted small' }, r.address ?? ''),
              ),
            );
          })
        : h('div', { class: 'card empty' }, h('span', { class: 'big' }, '🔍'), 'No restaurants match that search.'),
    );
  }

  const active = orders.find((o) => !TERMINAL.has(o.status));
  mount(
    page,
    h(
      'section',
      { class: 'hero-search' },
      h('h1', {}, 'Discover the best food near you'),
      h('p', {}, `${restaurants.length} kitchens delivering around Connaught Place, New Delhi`),
      h(
        'div',
        { class: 'searchbar' },
        h('div', { class: 'loc' }, '📍 Connaught Place'),
        h('input', {
          placeholder: 'Search for a restaurant or a dish',
          'aria-label': 'Search restaurants and dishes',
          oninput: (e) => {
            query = e.target.value;
            render();
          },
        }),
      ),
    ),
    active
      ? h(
          'a',
          { class: 'order-row', href: `#/order/${active.id}` },
          h('span', { class: 'ico' }, '🛵'),
          h(
            'div',
            { class: 'grow' },
            h('b', {}, `Your order from ${active.restaurant?.name ?? 'the restaurant'}`),
            h('div', { class: 'muted small' }, `${shortId(active.id)} · placed ${ago(active.created_at)}`),
          ),
          statusBadge(active.status),
          h('span', { class: 'btn sm' }, 'Track'),
        )
      : null,
    h('h2', { class: 'section-title' }, 'Restaurants'),
    chips,
    grid,
  );
  if (active) page.children[1].style.marginBottom = '24px';
  render();
}

// ------------------------------------------------------------------ menu + cart
const CART_KEY = 'tomato.cart';
function loadCart(restaurantId) {
  try {
    const c = JSON.parse(sessionStorage.getItem(CART_KEY) ?? 'null');
    return c?.restaurantId === restaurantId ? c.items : {};
  } catch {
    return {};
  }
}
function saveCart(restaurantId, items) {
  sessionStorage.setItem(CART_KEY, JSON.stringify({ restaurantId, items }));
}

export async function restaurantMenu(page, restaurantId) {
  const { restaurants } = await api('GET', '/api/restaurants');
  const r = restaurants.find((x) => x.id === restaurantId);
  if (!r) throw new ApiError(404, 'NOT_FOUND', 'Restaurant not found');
  const menu = menuFor(r);
  const look = restaurantLook(r);
  const cart = loadCart(r.id);
  const list = h('div', {});
  const cartBox = h('div', { class: 'card cart' });
  const address = h(
    'select',
    { class: 'input', 'aria-label': 'Delivery address' },
    ADDRESSES.map((a) => h('option', { value: a.id }, a.label)),
  );
  const notes = h('input', { class: 'input', placeholder: 'Cooking notes (optional)', maxlength: 200 });
  let placing = false;
  // One key per checkout attempt: a retried request returns the same order.
  let idempotencyKey = uuid();

  const lines = () => menu.filter((d) => cart[d.name] > 0).map((d) => ({ ...d, qty: cart[d.name] }));
  const total = () => lines().reduce((s, l) => s + l.price * l.qty, 0);

  function setQty(name, qty) {
    if (qty > 0) cart[name] = Math.min(qty, 20);
    else delete cart[name];
    saveCart(r.id, cart);
    idempotencyKey = uuid();
    render();
  }

  async function place(btn) {
    if (placing) return;
    placing = true;
    btn.disabled = true;
    btn.textContent = 'Placing order…';
    const preset = ADDRESSES.find((a) => a.id === address.value);
    const body = {
      restaurant_id: r.id,
      items: lines().map((l) => ({ name: l.name, unit_price: l.price, quantity: l.qty })),
      ...(preset?.lat
        ? { delivery: { lat: preset.lat, lng: preset.lng, address: preset.label.split('·')[1]?.trim() } }
        : {}),
      ...(notes.value.trim() ? { notes: notes.value.trim() } : {}),
    };
    try {
      let order;
      try {
        order = await api('POST', '/api/orders', body, { 'Idempotency-Key': idempotencyKey });
      } catch (e) {
        if (e instanceof ApiError) throw e;
        // Network failure: retry once with the SAME key; the API returns the original order.
        order = await api('POST', '/api/orders', body, { 'Idempotency-Key': idempotencyKey });
      }
      sessionStorage.removeItem(CART_KEY);
      toast('Order placed! Complete payment to send it to the kitchen.', 'ok');
      location.hash = `#/order/${order.id}`;
    } catch (e) {
      toastError(e);
      btn.disabled = false;
      btn.textContent = 'Place order';
    } finally {
      placing = false;
    }
  }

  function render() {
    mount(
      list,
      menu.map((d) => {
        const qty = cart[d.name] ?? 0;
        return h(
          'div',
          { class: 'menu-item' },
          h(
            'div',
            { class: 'info' },
            h(
              'h4',
              {},
              h('span', { class: `veg ${d.veg ? '' : 'non'}`, title: d.veg ? 'Vegetarian' : 'Non-vegetarian' }),
              d.name,
            ),
            h('div', { class: 'price' }, rupees(d.price)),
            h('div', { class: 'desc' }, d.desc),
          ),
          h(
            'div',
            { class: 'dish' },
            d.emoji,
            h(
              'div',
              { class: 'qty' },
              qty === 0
                ? h('button', { class: 'add', onclick: () => setQty(d.name, 1), 'aria-label': `Add ${d.name}` }, 'ADD')
                : [
                    h('button', { onclick: () => setQty(d.name, qty - 1), 'aria-label': `Remove one ${d.name}` }, '−'),
                    h('span', {}, qty),
                    h('button', { onclick: () => setQty(d.name, qty + 1), 'aria-label': `Add one ${d.name}` }, '+'),
                  ],
            ),
          ),
        );
      }),
    );
    const ls = lines();
    const placeBtn = h(
      'button',
      { class: 'btn block lg', disabled: !ls.length || !r.is_open, onclick: (e) => place(e.currentTarget) },
      r.is_open ? 'Place order' : 'Restaurant closed',
    );
    mount(
      cartBox,
      h('h3', {}, 'Your cart'),
      ls.length
        ? [
            ls.map((l) =>
              h(
                'div',
                { class: 'cart-line' },
                h('span', {}, `${l.qty} × ${l.name}`),
                h('span', {}, rupees(l.price * l.qty)),
              ),
            ),
            h('div', { class: 'cart-total' }, h('span', {}, 'To pay'), h('span', {}, rupees(total()))),
            h(
              'div',
              { class: 'stack' },
              h('div', {}),
              h('label', { class: 'field' }, 'Deliver to', address),
              notes,
              placeBtn,
            ),
            h(
              'p',
              { class: 'muted small' },
              'Sent once, even if you double-click or the network drops (Idempotency-Key).',
            ),
          ]
        : h('div', { class: 'empty' }, h('span', { class: 'big' }, '🛒'), 'Your cart is empty. Add something tasty.'),
    );
  }

  mount(
    page,
    h('a', { href: '#/', class: 'muted small' }, '← All restaurants'),
    h(
      'div',
      { class: 'rest-header' },
      h('div', { class: `cover ${look.coverClass}` }, look.emoji),
      h(
        'div',
        {},
        h('h1', {}, r.name),
        h('p', { class: 'muted' }, cuisinesFor(r).join(' · ')),
        h('p', { class: 'muted small' }, `${r.address ?? ''} · ~${r.prep_minutes} min prep`),
      ),
    ),
    h('div', { class: 'grid-2' }, h('div', { class: 'card' }, h('h3', {}, 'Menu'), list), cartBox),
  );
  render();
}

// ------------------------------------------------------------------ order list
export async function customerOrders(page) {
  const { orders } = await api('GET', '/api/orders?limit=50');
  mount(
    page,
    h('h2', { class: 'section-title' }, 'My orders'),
    orders.length
      ? h(
          'div',
          { class: 'stack' },
          orders.map((o) =>
            h(
              'a',
              { class: 'order-row', href: `#/order/${o.id}` },
              h('span', { class: 'ico' }, o.status === 'DELIVERED' ? '✅' : o.status === 'CANCELLED' ? '✖️' : '🛵'),
              h(
                'div',
                { class: 'grow' },
                h('b', {}, o.restaurant?.name ?? 'Restaurant'),
                h(
                  'div',
                  { class: 'muted small' },
                  `${shortId(o.id)} · ${o.items.map((i) => `${i.quantity}× ${i.name}`).join(', ')}`,
                ),
              ),
              h('div', { class: 'muted small' }, ago(o.created_at)),
              h('b', {}, rupees(o.total)),
              statusBadge(o.status),
            ),
          ),
        )
      : h(
          'div',
          { class: 'card empty' },
          h('span', { class: 'big' }, '🍽️'),
          'No orders yet. ',
          h('a', { href: '#/' }, 'Find something to eat'),
        ),
  );
}

// ------------------------------------------------------------------ live tracking
function headline(o) {
  const rider = o.rider?.name ?? 'Your rider';
  switch (o.status) {
    case 'CANCELLED':
      return 'Order cancelled';
    case 'PLACED':
      return o.payment_status === 'SUCCEEDED'
        ? 'Waiting for the restaurant to accept'
        : 'Complete payment to confirm your order';
    case 'ACCEPTED':
      return `${o.restaurant?.name ?? 'The restaurant'} is preparing your food`;
    case 'READY':
      return o.rider ? `${rider} is heading to the restaurant` : 'Food is ready. Finding a rider nearby…';
    case 'PICKED_UP':
      return `${rider} is on the way to you`;
    case 'DELIVERED':
      return 'Delivered. Enjoy your meal! 🎉';
    default:
      return o.status;
  }
}

const STEPS = [
  ['created_at', 'Order placed'],
  ['paid_at', 'Payment confirmed'],
  ['accepted_at', 'Restaurant accepted'],
  ['ready_at', 'Food is ready'],
  ['assigned_at', 'Rider assigned'],
  ['picked_up_at', 'Picked up'],
  ['delivered_at', 'Delivered'],
];

const FEED_TEXT = {
  'order.placed': 'Order placed',
  'payment.succeeded': 'Payment confirmed',
  'payment.failed': 'Payment failed',
  'rider.assigned': 'Rider assigned',
  'dispatch.offer_created': 'Offer sent to a nearby rider',
  'dispatch.offer_expired': 'Rider did not respond in 30 s, trying the next one',
  'dispatch.offer_rejected': 'Rider declined, trying the next one',
  'dispatch.no_rider_available': 'No rider free yet, retrying',
};

export async function trackOrder(page, orderId) {
  const s = session.get();
  let order = await api('GET', `/api/orders/${orderId}`);
  let eta = null;
  let riderFix = null;

  const map = createMap({ height: 330 });
  const headlineEl = h('div', { class: 'headline' });
  const subEl = h('div', { class: 'muted' });
  const etaEl = h('div', { class: 'eta-box' });
  const live = h('span', { class: 'live-pill off' }, h('span', { class: 'dot' }), 'Connecting…');
  const steps = h('ol', { class: 'steps' });
  const feed = h('div', { class: 'feed' });
  const payBox = h('div', {});
  const actions = h('div', { class: 'row wrap' });
  const itemsBox = h('div', {});

  function addFeed(text, at) {
    feed.prepend(h('div', {}, h('time', {}, time(at ?? new Date().toISOString())), h('span', {}, text)));
  }

  function renderOrder() {
    headlineEl.textContent = headline(order);
    subEl.textContent = `${order.restaurant?.name ?? ''} · ${shortId(order.id)} · ${rupees(order.total)}`;
    const t = TERMINAL.has(order.status) ? null : etaText(eta);
    mount(
      etaEl,
      order.status === 'DELIVERED'
        ? [h('div', { class: 'num' }, '✓'), h('div', { class: 'lbl' }, `at ${time(order.timestamps.delivered_at)}`)]
        : t
          ? [
              h('div', { class: 'lbl' }, 'Arriving in'),
              h('div', { class: 'num' }, t),
              h('div', { class: 'lbl' }, `${eta.confidence} confidence`),
            ]
          : [h('div', { class: 'lbl' }, 'ETA'), h('div', { class: 'num' }, '–')],
    );
    const ts = order.timestamps;
    const currentIdx = STEPS.findIndex(([k]) => !ts[k]);
    mount(
      steps,
      STEPS.map(([k, label], i) =>
        h(
          'li',
          { class: ts[k] ? 'done' : order.status !== 'CANCELLED' && i === currentIdx ? 'current' : '' },
          h('span', { class: 'bullet' }),
          h('b', {}, label),
          h(
            'div',
            { class: 't' },
            ts[k] ? time(ts[k]) : i === currentIdx && order.status !== 'CANCELLED' ? 'in progress' : '',
          ),
        ),
      ),
      order.status === 'CANCELLED'
        ? h(
            'li',
            { class: 'cancel' },
            h('span', { class: 'bullet' }),
            h('b', {}, 'Cancelled'),
            h('div', { class: 't' }, order.cancel_reason ?? ''),
          )
        : null,
    );

    const unpaid = order.payment_status !== 'SUCCEEDED' && order.status === 'PLACED';
    mount(
      payBox,
      unpaid
        ? h(
            'div',
            { class: 'pay-box stack' },
            h('div', { class: 'row between' }, h('b', {}, 'Payment pending'), h('b', {}, rupees(order.total))),
            h(
              'p',
              { class: 'small muted' },
              'Demo payment: the server signs a payment.succeeded webhook (HMAC-SHA256) and processes it exactly like the real provider.',
            ),
            h(
              'button',
              { class: 'btn green block', onclick: (e) => pay(e.currentTarget) },
              `Pay ${rupees(order.total)}`,
            ),
          )
        : null,
    );
    mount(
      actions,
      order.status === 'PLACED' && s.user.role === 'customer'
        ? h('button', { class: 'btn ghost sm', onclick: cancel }, 'Cancel order')
        : null,
      h(
        'a',
        { class: 'btn ghost sm', href: s.user.role === 'admin' ? '#/admin' : '#/orders' },
        s.user.role === 'admin' ? 'Back to operations' : 'All orders',
      ),
    );
    mount(
      itemsBox,
      order.items.map((i) =>
        h(
          'div',
          { class: 'cart-line' },
          h('span', {}, `${i.quantity} × ${i.name}`),
          h('span', {}, rupees(i.unit_price * i.quantity)),
        ),
      ),
      h('div', { class: 'cart-total' }, h('span', {}, 'Total'), h('span', {}, rupees(order.total))),
      order.delivery?.address ? h('p', { class: 'muted small' }, `Deliver to: ${order.delivery.address}`) : null,
    );
    drawMap();
  }

  function drawMap() {
    const restaurant = order.restaurant ? { lat: order.restaurant.lat, lng: order.restaurant.lng } : null;
    const home = order.delivery ? { lat: order.delivery.lat, lng: order.delivery.lng } : null;
    const showRider = riderFix && order.rider && !TERMINAL.has(order.status);
    map.update({
      restaurant,
      home,
      rider: showRider ? riderFix : null,
      riderLabel: order.rider?.name ?? 'Rider',
      riderTarget: showRider ? (order.status === 'PICKED_UP' ? home : restaurant) : null,
    });
  }

  async function refresh() {
    order = await api('GET', `/api/orders/${orderId}`);
    renderOrder();
  }

  async function pay(btn) {
    btn.disabled = true;
    btn.textContent = 'Processing payment…';
    try {
      await api('POST', `/api/eval/payments/${order.id}/succeed`, {});
      toast('Payment successful. Sent to the kitchen!', 'ok');
      await refresh();
    } catch (e) {
      if (e instanceof ApiError && e.status === 404 && e.code !== 'ORDER_NOT_FOUND') {
        toast('Demo payments need EVAL_MODE=true on the API (or send a signed webhook).', 'error');
      } else toastError(e);
      btn.disabled = false;
      btn.textContent = `Pay ${rupees(order.total)}`;
    }
  }

  async function cancel() {
    if (!confirm('Cancel this order?')) return;
    try {
      await api('POST', `/api/orders/${order.id}/status`, { status: 'CANCELLED', reason: 'Cancelled by customer' });
      toast('Order cancelled');
      await refresh();
    } catch (e) {
      toastError(e);
    }
  }

  // History so far, oldest first (the stream then adds new events on top).
  STEPS.filter(([k]) => order.timestamps[k])
    .sort(([a], [b]) => new Date(order.timestamps[a]) - new Date(order.timestamps[b]))
    .forEach(([k, label]) => addFeed(label, order.timestamps[k]));
  if (order.timestamps.cancelled_at) addFeed('Cancelled', order.timestamps.cancelled_at);

  // ---- live updates over SSE (EventSource reconnects with Last-Event-ID)
  // The user may have navigated away while the order was loading.
  if (!document.getElementById('app')?.contains(page)) return;
  const es = new EventSource(apiUrl(`/api/orders/${orderId}/track?access_token=${encodeURIComponent(s.token)}`));
  onLeave(() => es.close());
  const setLive = (on, text) => {
    live.className = `live-pill ${on ? '' : 'off'}`;
    mount(live, h('span', { class: 'dot' }), text);
  };
  es.addEventListener('open', () => setLive(true, 'LIVE'));
  es.addEventListener('error', () => setLive(false, TERMINAL.has(order.status) ? 'Finished' : 'Reconnecting…'));
  es.addEventListener('snapshot', (ev) => {
    const d = JSON.parse(ev.data);
    order = d.order;
    eta = d.eta;
    riderFix = d.rider_location;
    renderOrder();
  });
  for (const name of ['status', 'payment', 'dispatch', 'rider_assigned', 'delivered', 'event']) {
    es.addEventListener(name, (ev) => {
      const d = JSON.parse(ev.data);
      const label =
        d.type === 'order.status_changed'
          ? `Status → ${d.status}`
          : (FEED_TEXT[d.type] ?? d.type.replace(/[._]/g, ' '));
      addFeed(label, d.at);
      if (name === 'rider_assigned') toast('A rider has been assigned to your order 🛵', 'ok');
      if (name === 'delivered') toast('Your order has been delivered. Enjoy! 🎉', 'ok');
      void refresh();
    });
  }
  es.addEventListener('location', (ev) => {
    const d = JSON.parse(ev.data);
    riderFix = { lat: d.lat, lng: d.lng };
    drawMap();
  });
  es.addEventListener('eta', (ev) => {
    eta = JSON.parse(ev.data);
    renderOrder();
  });
  es.addEventListener('end', () => {
    es.close();
    setLive(false, 'Finished');
  });
  es.addEventListener('shutdown', () => setLive(false, 'Server restarting…'));
  // Safety net in case the stream is blocked by a proxy.
  every(
    15000,
    async () => {
      if (!TERMINAL.has(order.status)) await refresh();
    },
    page,
  );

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
          { class: 'card stack' },
          h('div', { class: 'track-head' }, h('div', { class: 'stack' }, live, headlineEl, subEl), etaEl),
          payBox,
          map.el,
          h(
            'div',
            { class: 'map-legend' },
            h('span', {}, '🍽️ Restaurant'),
            h('span', {}, '🏠 Drop-off'),
            h('span', {}, '🛵 Rider (live GPS)'),
          ),
        ),
        h('div', { class: 'card' }, h('h3', {}, 'Live updates'), feed),
      ),
      h(
        'div',
        { class: 'stack' },
        h('div', { class: 'card' }, h('h3', {}, 'Order status'), steps, actions),
        supportChat(order.id),
        h('div', { class: 'card' }, h('h3', {}, 'Your order'), itemsBox),
      ),
    ),
  );
  renderOrder();
}

// ------------------------------------------------------------------ support chat
function supportChat(orderId) {
  const log = h('div', { class: 'chat-log' });
  const input = h('input', {
    class: 'input',
    placeholder: 'Ask about this order…',
    maxlength: 500,
    'aria-label': 'Question for support',
  });
  const say = (who, text, meta) => {
    log.append(h('div', { class: `msg ${who}` }, text, meta ? h('span', { class: 'meta' }, meta) : null));
    log.scrollTop = log.scrollHeight;
  };
  say(
    'bot',
    'Hi! I can check this order’s status, your rider’s live location, the timeline, and whether it’s running late.',
  );

  async function ask(q) {
    const question = q.trim();
    if (!question) return;
    input.value = '';
    say('me', question);
    const typing = h('div', { class: 'msg bot muted' }, 'Checking your order…');
    log.append(typing);
    try {
      const res = await api('POST', '/api/support/ask', { order_id: orderId, question });
      typing.remove();
      const tools = res.tools_used?.length
        ? ` · checked: ${[...new Set(res.tools_used.map((t) => t.name))].join(', ')}`
        : '';
      say('bot', res.answer, `${res.mode === 'ai' ? `AI (${res.provider})` : 'Answer from live order data'}${tools}`);
    } catch (e) {
      typing.remove();
      say('bot', e instanceof ApiError ? e.message : 'Support is unavailable right now.');
    }
  }

  return h(
    'div',
    { class: 'card chat' },
    h('h3', {}, 'Help with this order'),
    log,
    h(
      'div',
      { class: 'quick' },
      ['Where is my order?', 'Why is it late?', 'When will it arrive?'].map((q) =>
        h('button', { onclick: () => ask(q) }, q),
      ),
    ),
    h(
      'form',
      {
        class: 'row',
        onsubmit: (e) => {
          e.preventDefault();
          void ask(input.value);
        },
      },
      input,
      h('button', { class: 'btn', type: 'submit' }, 'Send'),
    ),
  );
}

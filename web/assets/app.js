import { api, apiUrl, ApiError, h, mount, runCleanups, session, toast } from './lib.js';
import { customerHome, customerOrders, restaurantMenu, trackOrder } from './customer.js';
import { kitchenBoard } from './kitchen.js';
import { riderApp } from './rider.js';
import { adminConsole } from './admin.js';
import { SHOW_ADMIN_DEMO } from './config.js';

const root = document.getElementById('app');

const HOME = { customer: '#/', restaurant: '#/kitchen', rider: '#/rider', admin: '#/admin' };
const NAV = {
  customer: [
    ['#/', 'Order food'],
    ['#/orders', 'My orders'],
  ],
  restaurant: [['#/kitchen', 'Kitchen']],
  rider: [['#/rider', 'Deliveries']],
  admin: [['#/admin', 'Operations']],
};

const DEMO_ACCOUNTS = [
  { email: 'customer1@tomato.local', title: 'Customer', sub: 'Order & track live', emoji: '😋' },
  { email: 'restaurant1@tomato.local', title: 'Restaurant', sub: 'Spice Route kitchen', emoji: '👩‍🍳' },
  { email: 'rider1@tomato.local', title: 'Rider', sub: 'Accept & deliver', emoji: '🛵' },
  { email: 'admin@tomato.local', title: 'Admin', sub: 'Operations console', emoji: '🧭' },
];
const DEMO_PASSWORD = 'Password123!';

function header(user) {
  const current = location.hash || '#/';
  const initials = (user.name ?? user.email)
    .split(/\s+/)
    .map((p) => p[0])
    .join('')
    .slice(0, 2)
    .toUpperCase();
  return h(
    'header',
    { class: 'topbar' },
    h(
      'div',
      { class: 'topbar-inner' },
      h('a', { class: 'brand', href: HOME[user.role] }, 'tomato', h('span', { class: 'live' }, 'LIVE')),
      h(
        'nav',
        { class: 'nav' },
        (NAV[user.role] ?? []).map(([href, label]) =>
          h(
            'a',
            { href, class: current === href || (href !== '#/' && current.startsWith(href)) ? 'active' : '' },
            label,
          ),
        ),
        h('a', { href: apiUrl('/docs/'), target: '_blank', rel: 'noopener' }, 'API docs'),
      ),
      h(
        'div',
        { class: 'who' },
        h('div', {}, h('div', {}, h('b', {}, user.name)), h('div', { class: 'role-tag' }, user.role)),
        h('div', { class: 'avatar', title: user.email }, initials),
        h(
          'button',
          {
            class: 'btn ghost sm',
            onclick: () => {
              session.clear();
              location.hash = '#/login';
            },
          },
          'Sign out',
        ),
      ),
    ),
  );
}

// ------------------------------------------------------------------ auth view
function authView() {
  let mode = 'login';
  const error = h('div', { class: 'error-text' });
  const body = h('div', {});

  async function signIn(email, password) {
    error.textContent = '';
    try {
      const res = await api('POST', '/api/auth/login', { email, password });
      session.set({ token: res.token, user: res.user });
      toast(`Welcome, ${res.user.name}!`, 'ok');
      const target = HOME[res.user.role] ?? '#/';
      // Changing the hash triggers route() via hashchange; only call it directly if it doesn't change.
      if (location.hash === target) void route();
      else location.hash = target;
    } catch (e) {
      error.textContent =
        e instanceof ApiError && e.status === 401 && DEMO_ACCOUNTS.some((a) => a.email === email)
          ? 'Demo account not found. Run "npm run db:seed" first.'
          : e instanceof ApiError
            ? e.message
            : 'Cannot reach the API.';
    }
  }

  function loginForm() {
    const email = h('input', {
      class: 'input',
      type: 'email',
      placeholder: 'you@example.com',
      autocomplete: 'username',
      required: true,
    });
    const password = h('input', {
      class: 'input',
      type: 'password',
      placeholder: 'Password',
      autocomplete: 'current-password',
      required: true,
    });
    return h(
      'div',
      { class: 'stack' },
      h(
        'div',
        {},
        h('b', {}, 'One-click demo accounts'),
        h('p', { class: 'muted small' }, 'Seeded by npm run db:seed · password Password123!'),
      ),
      h(
        'div',
        { class: 'demo-grid' },
        DEMO_ACCOUNTS.filter((a) => SHOW_ADMIN_DEMO || a.title !== 'Admin').map((a) =>
          h(
            'button',
            {
              class: 'demo-btn',
              type: 'button',
              onclick: () => signIn(a.email, DEMO_PASSWORD),
              dataset: { email: a.email },
            },
            h('span', { class: 'emoji' }, a.emoji),
            h('div', {}, h('b', {}, a.title), h('span', {}, a.sub)),
          ),
        ),
      ),
      h('div', { class: 'divider' }, 'or sign in with email'),
      h(
        'form',
        {
          class: 'stack',
          onsubmit: (ev) => {
            ev.preventDefault();
            void signIn(email.value, password.value);
          },
        },
        h('label', { class: 'field' }, 'Email', email),
        h('label', { class: 'field' }, 'Password', password),
        error,
        h('button', { class: 'btn block lg', type: 'submit' }, 'Sign in'),
      ),
    );
  }

  function registerForm() {
    const role = h(
      'select',
      { class: 'input' },
      h('option', { value: 'customer' }, 'Customer: order food'),
      h('option', { value: 'restaurant' }, 'Restaurant partner'),
      h('option', { value: 'rider' }, 'Delivery rider'),
    );
    const name = h('input', { class: 'input', placeholder: 'Name', required: true, maxlength: 100 });
    const email = h('input', { class: 'input', type: 'email', placeholder: 'you@example.com', required: true });
    const password = h('input', {
      class: 'input',
      type: 'password',
      placeholder: 'At least 8 characters',
      minlength: 8,
      required: true,
    });
    return h(
      'form',
      {
        class: 'stack',
        onsubmit: async (ev) => {
          ev.preventDefault();
          error.textContent = '';
          // New Delhi, Connaught Place area: same neighbourhood as the seed data.
          const near = { lat: 28.6139 + (Math.random() - 0.5) * 0.02, lng: 77.209 + (Math.random() - 0.5) * 0.02 };
          const body = { role: role.value, name: name.value, email: email.value, password: password.value };
          if (role.value !== 'rider') Object.assign(body, near);
          if (role.value === 'restaurant') body.address = 'Connaught Place, New Delhi';
          try {
            await api('POST', '/api/auth/register', body);
            await signIn(email.value, password.value);
          } catch (e) {
            error.textContent = e instanceof ApiError ? e.message : 'Cannot reach the API.';
          }
        },
      },
      h('label', { class: 'field' }, 'I am a', role),
      h('label', { class: 'field' }, 'Name', name),
      h('label', { class: 'field' }, 'Email', email),
      h('label', { class: 'field' }, 'Password', password),
      error,
      h('button', { class: 'btn block lg', type: 'submit' }, 'Create account'),
    );
  }

  const tabs = h('div', { class: 'tabs' });
  function render() {
    mount(
      tabs,
      h('button', { class: mode === 'login' ? 'active' : '', onclick: () => ((mode = 'login'), render()) }, 'Sign in'),
      h(
        'button',
        { class: mode === 'register' ? 'active' : '', onclick: () => ((mode = 'register'), render()) },
        'Create account',
      ),
    );
    error.textContent = '';
    mount(body, mode === 'login' ? loginForm() : registerForm());
  }
  render();

  return h(
    'div',
    { class: 'auth' },
    h(
      'section',
      { class: 'auth-hero' },
      h('div', { class: 'brand' }, 'tomato', h('span', { class: 'live' }, 'LIVE')),
      h(
        'div',
        {},
        h('h1', {}, 'Hungry? Watch your food come to you.'),
        h(
          'p',
          {},
          'Order from kitchens near you, then follow your rider on the map, live, with an ETA that updates as they ride.',
        ),
      ),
      h(
        'div',
        { class: 'hero-points' },
        h('div', {}, h('b', {}, '30 s'), 'rider offers'),
        h('div', {}, h('b', {}, 'Live'), 'GPS tracking'),
        h('div', {}, h('b', {}, '24×7'), 'AI support'),
      ),
      h('div', { class: 'hero-plate', 'aria-hidden': 'true' }, '🍅'),
    ),
    h('section', { class: 'auth-panel' }, h('div', { class: 'auth-card card' }, tabs, body)),
  );
}

// ------------------------------------------------------------------ router
async function route() {
  runCleanups();
  const hash = location.hash || '#/';
  const s = session.get();
  if (!s?.token) {
    if (hash !== '#/login') location.replace('#/login');
    mount(root, authView());
    return;
  }
  const user = s.user;
  if (hash === '#/login') {
    location.replace(HOME[user.role] ?? '#/');
    return;
  }

  const page = h('main', { class: 'page' });
  mount(root, header(user), page);

  const parts = hash.slice(2).split('/');
  const view =
    user.role === 'customer'
      ? parts[0] === ''
        ? () => customerHome(page)
        : parts[0] === 'r'
          ? () => restaurantMenu(page, parts[1])
          : parts[0] === 'orders'
            ? () => customerOrders(page)
            : parts[0] === 'order'
              ? () => trackOrder(page, parts[1])
              : null
      : user.role === 'restaurant'
        ? parts[0] === 'kitchen'
          ? () => kitchenBoard(page, user)
          : null
        : user.role === 'rider'
          ? parts[0] === 'rider'
            ? () => riderApp(page, user)
            : null
          : user.role === 'admin'
            ? parts[0] === 'admin'
              ? () => adminConsole(page)
              : parts[0] === 'order'
                ? () => trackOrder(page, parts[1])
                : null
            : null;

  if (!view) {
    location.replace(HOME[user.role] ?? '#/');
    return;
  }
  try {
    await view();
  } catch (e) {
    mount(
      page,
      h(
        'div',
        { class: 'card empty' },
        h('span', { class: 'big' }, '😕'),
        e instanceof ApiError ? e.message : 'Could not load this page.',
      ),
    );
  }
}

window.addEventListener('hashchange', route);
// Validate a stored session once on load (tokens expire).
(async () => {
  if (session.get()?.token) {
    try {
      const me = await api('GET', '/api/auth/me');
      session.set({ ...session.get(), user: me.user });
    } catch {
      session.clear();
    }
  }
  await route();
})();

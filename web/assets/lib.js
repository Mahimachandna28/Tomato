import { API_BASE } from './config.js';

// Shared helpers: DOM builder (no innerHTML, so API data can never inject markup),
// API client, formatting and toasts.

export function h(tag, attrs, ...children) {
  const svg = tag.startsWith('svg:');
  const el = svg ? document.createElementNS('http://www.w3.org/2000/svg', tag.slice(4)) : document.createElement(tag);
  for (const [k, v] of Object.entries(attrs ?? {})) {
    if (v === undefined || v === null || v === false) continue;
    if (k.startsWith('on') && typeof v === 'function') el.addEventListener(k.slice(2).toLowerCase(), v);
    else if (k === 'class') el.setAttribute('class', v);
    else if (k === 'dataset') Object.assign(el.dataset, v);
    else if (k === 'value' && !svg) el.value = v;
    else if (v === true) el.setAttribute(k, '');
    else el.setAttribute(k, String(v));
  }
  append(el, children);
  return el;
}

function append(el, children) {
  for (const c of children.flat(Infinity)) {
    if (c === null || c === undefined || c === false) continue;
    el.append(c instanceof Node ? c : document.createTextNode(String(c)));
  }
}

export function mount(target, ...children) {
  target.replaceChildren();
  append(target, children);
}

// ------------------------------------------------------------------ session
const KEY = 'tomato.session';
export const session = {
  get() {
    try {
      return JSON.parse(localStorage.getItem(KEY) ?? 'null');
    } catch {
      return null;
    }
  },
  set(s) {
    localStorage.setItem(KEY, JSON.stringify(s));
  },
  clear() {
    localStorage.removeItem(KEY);
  },
};

// ------------------------------------------------------------------ API
export class ApiError extends Error {
  constructor(status, code, message, details) {
    super(message);
    this.status = status;
    this.code = code;
    this.details = details;
  }
}

/** Absolute URL of an API path (the API may be on another origin). */
export const apiUrl = (path) => `${API_BASE}${path}`;

export async function api(method, path, body, headers = {}) {
  const s = session.get();
  const res = await fetch(apiUrl(path), {
    method,
    headers: {
      ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
      ...(s?.token ? { Authorization: `Bearer ${s.token}` } : {}),
      ...headers,
    },
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  let data = null;
  try {
    data = text ? JSON.parse(text) : null;
  } catch {
    data = null;
  }
  if (!res.ok) {
    const err = data?.error ?? {};
    if (res.status === 401 && s?.token && !path.startsWith('/api/auth/login')) {
      session.clear();
      location.hash = '#/login';
    }
    throw new ApiError(res.status, err.code ?? `HTTP_${res.status}`, err.message ?? res.statusText, err.details);
  }
  return data;
}

export function uuid() {
  if (crypto.randomUUID) return crypto.randomUUID();
  const b = crypto.getRandomValues(new Uint8Array(16));
  b[6] = (b[6] & 0x0f) | 0x40;
  b[8] = (b[8] & 0x3f) | 0x80;
  const x = [...b].map((v) => v.toString(16).padStart(2, '0')).join('');
  return `${x.slice(0, 8)}-${x.slice(8, 12)}-${x.slice(12, 16)}-${x.slice(16, 20)}-${x.slice(20)}`;
}

// ------------------------------------------------------------------ formatting
export const rupees = (n) => `₹${Number(n ?? 0).toLocaleString('en-IN')}`;
export const shortId = (id) => (id ? `#${String(id).slice(0, 8)}` : '');
export const time = (iso) =>
  iso ? new Date(iso).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' }) : '';
export const ago = (iso) => {
  if (!iso) return '';
  const s = Math.max(0, Math.round((Date.now() - new Date(iso).getTime()) / 1000));
  if (s < 60) return `${s}s ago`;
  if (s < 3600) return `${Math.floor(s / 60)}m ago`;
  return `${Math.floor(s / 3600)}h ago`;
};
export function etaText(eta) {
  if (!eta || eta.eta_seconds === null || eta.eta_seconds === undefined) return null;
  const m = Math.max(1, Math.round(eta.eta_seconds / 60));
  return `${m} min`;
}

export const STATUS_LABEL = {
  PLACED: 'Placed',
  ACCEPTED: 'Preparing',
  READY: 'Ready for pickup',
  PICKED_UP: 'On the way',
  DELIVERED: 'Delivered',
  CANCELLED: 'Cancelled',
};
const STATUS_TONE = {
  PLACED: 'amber',
  ACCEPTED: 'blue',
  READY: 'blue',
  PICKED_UP: 'red',
  DELIVERED: 'green',
  CANCELLED: '',
};
export const statusBadge = (s) => h('span', { class: `badge ${STATUS_TONE[s] ?? ''}` }, STATUS_LABEL[s] ?? s);

// ------------------------------------------------------------------ toasts
export function toast(message, kind = '') {
  const box = document.getElementById('toasts');
  const el = h('div', { class: `toast ${kind}` }, message);
  box.append(el);
  setTimeout(() => el.remove(), 4200);
}
export const toastError = (e) => toast(e instanceof ApiError ? e.message : 'Something went wrong. Try again.', 'error');

// ------------------------------------------------------------------ lifecycle
// Views register cleanups (timers, EventSources) that run on navigation.
const cleanups = [];
export const onLeave = (fn) => cleanups.push(fn);
export function runCleanups() {
  for (const fn of cleanups.splice(0)) {
    try {
      fn();
    } catch {
      /* ignore */
    }
  }
}
/**
 * Runs fn now and then every `ms` until the view is left. `page` is the view's
 * root element: a view that finished loading after the user navigated away is
 * detached, so its loops stop on their own instead of running in the background.
 */
export function every(ms, fn, page) {
  let stopped = false;
  let timer;
  const stop = () => {
    stopped = true;
    clearTimeout(timer);
  };
  const tick = async () => {
    if (stopped) return;
    if (page && !page.isConnected) return stop();
    try {
      await fn();
    } catch {
      /* keep polling */
    }
    if (!stopped) timer = setTimeout(tick, ms);
  };
  onLeave(stop);
  void tick();
  return stop;
}

// ------------------------------------------------------------------ geo
export function distanceKm(a, b) {
  const R = 6371;
  const toRad = (d) => (d * Math.PI) / 180;
  const dLat = toRad(b.lat - a.lat);
  const dLng = toRad(b.lng - a.lng);
  const x = Math.sin(dLat / 2) ** 2 + Math.cos(toRad(a.lat)) * Math.cos(toRad(b.lat)) * Math.sin(dLng / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(x));
}

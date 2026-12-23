import { API_BASE } from './config.js';
export { SHOW_ADMIN_DEMO } from './config.js';
import { createStore } from './store';
import type { Session } from './types';

/** Error from the API: `{ success: false, error: { code, message, details? } }`. */
export class ApiError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
    readonly details?: unknown,
  ) {
    super(message);
  }
}

const KEY = 'tomato.session';
function readSession(): Session | null {
  try {
    const s = JSON.parse(localStorage.getItem(KEY) ?? 'null') as Session | null;
    return s?.token && s.user ? s : null;
  } catch {
    return null;
  }
}

export const session = createStore<Session | null>(readSession());
session.subscribe((s) => {
  if (s) localStorage.setItem(KEY, JSON.stringify(s));
  else localStorage.removeItem(KEY);
});
// Another tab signed in or out.
window.addEventListener('storage', (e) => {
  if (e.key === KEY) session.set(readSession());
});

export const apiUrl = (path: string) => `${API_BASE}${path}`;

export async function api<T = unknown>(
  method: 'GET' | 'POST',
  path: string,
  body?: unknown,
  opts: { headers?: Record<string, string>; auth?: boolean; signal?: AbortSignal } = {},
): Promise<T> {
  const headers: Record<string, string> = { Accept: 'application/json', ...(opts.headers ?? {}) };
  const s = session.get();
  if (s && opts.auth !== false) headers.Authorization = `Bearer ${s.token}`;
  if (body !== undefined) headers['Content-Type'] = 'application/json';
  let res: Response;
  try {
    res = await fetch(apiUrl(path), {
      method,
      headers,
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: opts.signal,
    });
  } catch (err) {
    if ((err as Error).name === 'AbortError') throw err;
    throw new ApiError(0, 'NETWORK_ERROR', 'Could not reach TOMATO. Check your connection and try again.');
  }
  const text = await res.text();
  let data: unknown = null;
  try {
    data = text ? JSON.parse(text) : null;
  } catch {
    data = null;
  }
  if (!res.ok) {
    const e = (data as { error?: { code?: string; message?: string; details?: unknown } } | null)?.error;
    if (res.status === 401 && s && opts.auth !== false && path !== '/api/auth/login') session.set(null);
    throw new ApiError(
      res.status,
      e?.code ?? `HTTP_${res.status}`,
      e?.message ?? `Request failed (${res.status})`,
      e?.details,
    );
  }
  return data as T;
}

/** A user-facing sentence for any thrown error. */
export function errorText(err: unknown): string {
  if (err instanceof ApiError) {
    if (err.code === 'VALIDATION_ERROR' && Array.isArray(err.details) && err.details[0]) {
      const d = err.details[0] as { path?: string; message?: string };
      return d.message ? `${d.path ? `${d.path}: ` : ''}${d.message}` : err.message;
    }
    if (err.code === 'RATE_LIMITED') return 'Too many requests. Please wait a moment and try again.';
    return err.message;
  }
  return err instanceof Error ? err.message : 'Something went wrong';
}

export const newKey = () =>
  typeof crypto !== 'undefined' && 'randomUUID' in crypto
    ? crypto.randomUUID()
    : `${Date.now()}-${Math.random().toString(36).slice(2)}`;

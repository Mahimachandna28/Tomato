import { createStore } from './store';

export interface Toast {
  id: number;
  text: string;
  kind: 'ok' | 'error' | 'info';
}
export const toasts = createStore<Toast[]>([]);
let n = 0;

export function toast(text: string, kind: Toast['kind'] = 'info', ms = 4000) {
  const id = ++n;
  toasts.set((t) => [...t.slice(-3), { id, text, kind }]);
  setTimeout(() => toasts.set((t) => t.filter((x) => x.id !== id)), ms);
}

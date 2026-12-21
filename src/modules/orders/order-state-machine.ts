import type { OrderStatus } from '@prisma/client';
import type { RoleName } from '../../common/types/auth';

/**
 * Order lifecycle:
 *
 *   PLACED -> ACCEPTED -> READY -> PICKED_UP -> DELIVERED
 *      \          \          \          \
 *       +----------+----------+----------+--> CANCELLED
 *
 * Cancellation rules (who may cancel from which state):
 *   - customer (owner):    PLACED
 *   - restaurant (owner):  PLACED, ACCEPTED
 *   - admin (ops):         PLACED, ACCEPTED, READY, PICKED_UP
 * DELIVERED and CANCELLED are terminal.
 */
export const TRANSITIONS: Readonly<Record<OrderStatus, readonly OrderStatus[]>> = {
  PLACED: ['ACCEPTED', 'CANCELLED'],
  ACCEPTED: ['READY', 'CANCELLED'],
  READY: ['PICKED_UP', 'CANCELLED'],
  PICKED_UP: ['DELIVERED', 'CANCELLED'],
  DELIVERED: [],
  CANCELLED: [],
};

export const TERMINAL_STATUSES: readonly OrderStatus[] = ['DELIVERED', 'CANCELLED'];

export const CANCELLABLE_FROM: Readonly<Record<RoleName, readonly OrderStatus[]>> = {
  customer: ['PLACED'],
  restaurant: ['PLACED', 'ACCEPTED'],
  rider: [],
  admin: ['PLACED', 'ACCEPTED', 'READY', 'PICKED_UP'],
};

/** Which actor may drive each forward transition (admin may drive all). */
const FORWARD_ACTORS: Readonly<Record<string, readonly RoleName[]>> = {
  ACCEPTED: ['restaurant', 'admin'],
  READY: ['restaurant', 'admin'],
  PICKED_UP: ['rider', 'restaurant', 'admin'],
  DELIVERED: ['rider', 'admin'],
};

export function isLegalTransition(from: OrderStatus, to: OrderStatus): boolean {
  return TRANSITIONS[from].includes(to);
}

export function isTerminal(status: OrderStatus): boolean {
  return TERMINAL_STATUSES.includes(status);
}

export type TransitionDenial =
  | { ok: true }
  | { ok: false; reason: 'ILLEGAL_TRANSITION' | 'ROLE_NOT_ALLOWED' | 'CANCELLATION_NOT_ALLOWED' };

/** Pure check of graph legality + role permission. Ownership and payment are checked by the service. */
export function checkTransition(role: RoleName, from: OrderStatus, to: OrderStatus): TransitionDenial {
  if (!isLegalTransition(from, to)) return { ok: false, reason: 'ILLEGAL_TRANSITION' };
  if (to === 'CANCELLED') {
    return CANCELLABLE_FROM[role].includes(from) ? { ok: true } : { ok: false, reason: 'CANCELLATION_NOT_ALLOWED' };
  }
  const actors = FORWARD_ACTORS[to] ?? [];
  return actors.includes(role) ? { ok: true } : { ok: false, reason: 'ROLE_NOT_ALLOWED' };
}

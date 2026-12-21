import { describe, expect, it } from 'vitest';
import type { OrderStatus } from '@prisma/client';
import {
  CANCELLABLE_FROM,
  TRANSITIONS,
  checkTransition,
  isLegalTransition,
} from '../../src/modules/orders/order-state-machine';

const ALL: OrderStatus[] = ['PLACED', 'ACCEPTED', 'READY', 'PICKED_UP', 'DELIVERED', 'CANCELLED'];

describe('order state machine', () => {
  it('allows exactly the documented forward path and cancellations', () => {
    const legal = new Set([
      'PLACED>ACCEPTED',
      'ACCEPTED>READY',
      'READY>PICKED_UP',
      'PICKED_UP>DELIVERED',
      'PLACED>CANCELLED',
      'ACCEPTED>CANCELLED',
      'READY>CANCELLED',
      'PICKED_UP>CANCELLED',
    ]);
    for (const from of ALL) {
      for (const to of ALL) {
        expect(isLegalTransition(from, to), `${from}>${to}`).toBe(legal.has(`${from}>${to}`));
      }
    }
  });

  it('terminal states have no exits', () => {
    expect(TRANSITIONS.DELIVERED).toEqual([]);
    expect(TRANSITIONS.CANCELLED).toEqual([]);
  });

  it('rejects skipping and moving backwards', () => {
    expect(checkTransition('admin', 'PLACED', 'READY')).toEqual({ ok: false, reason: 'ILLEGAL_TRANSITION' });
    expect(checkTransition('admin', 'READY', 'ACCEPTED')).toEqual({ ok: false, reason: 'ILLEGAL_TRANSITION' });
    expect(checkTransition('admin', 'PLACED', 'DELIVERED')).toEqual({ ok: false, reason: 'ILLEGAL_TRANSITION' });
    expect(checkTransition('admin', 'DELIVERED', 'CANCELLED')).toEqual({ ok: false, reason: 'ILLEGAL_TRANSITION' });
  });

  it('enforces actor roles on forward transitions', () => {
    expect(checkTransition('restaurant', 'PLACED', 'ACCEPTED').ok).toBe(true);
    expect(checkTransition('customer', 'PLACED', 'ACCEPTED')).toEqual({ ok: false, reason: 'ROLE_NOT_ALLOWED' });
    expect(checkTransition('rider', 'ACCEPTED', 'READY')).toEqual({ ok: false, reason: 'ROLE_NOT_ALLOWED' });
    expect(checkTransition('rider', 'READY', 'PICKED_UP').ok).toBe(true);
    expect(checkTransition('restaurant', 'PICKED_UP', 'DELIVERED')).toEqual({ ok: false, reason: 'ROLE_NOT_ALLOWED' });
    expect(checkTransition('rider', 'PICKED_UP', 'DELIVERED').ok).toBe(true);
  });

  it('applies the cancellation rules per role', () => {
    expect(CANCELLABLE_FROM.customer).toEqual(['PLACED']);
    expect(checkTransition('customer', 'PLACED', 'CANCELLED').ok).toBe(true);
    expect(checkTransition('customer', 'ACCEPTED', 'CANCELLED')).toEqual({
      ok: false,
      reason: 'CANCELLATION_NOT_ALLOWED',
    });
    expect(checkTransition('restaurant', 'ACCEPTED', 'CANCELLED').ok).toBe(true);
    expect(checkTransition('restaurant', 'READY', 'CANCELLED')).toEqual({
      ok: false,
      reason: 'CANCELLATION_NOT_ALLOWED',
    });
    expect(checkTransition('rider', 'PICKED_UP', 'CANCELLED')).toEqual({
      ok: false,
      reason: 'CANCELLATION_NOT_ALLOWED',
    });
    expect(checkTransition('admin', 'PICKED_UP', 'CANCELLED').ok).toBe(true);
  });
});

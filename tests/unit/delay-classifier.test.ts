import { describe, expect, it } from 'vitest';
import { classifyDelay, type DelayInput } from '../../src/modules/support/delay-classifier';
import { detectIntent, groundingViolation } from '../../src/modules/support/support.service';

const t0 = new Date('2026-01-01T12:00:00Z');
const at = (min: number) => new Date(t0.getTime() + min * 60_000);
const base = (over: Partial<DelayInput>): DelayInput => ({
  status: 'PLACED',
  paymentStatus: 'SUCCEEDED',
  createdAt: t0,
  paidAt: at(1),
  prepMinutes: 15,
  transitMinutes: 10,
  riderOfflineAfterSeconds: 60,
  slaMinutes: 45,
  now: at(2),
  ...over,
});

describe('classifyDelay', () => {
  it('reports NO_DELAY for an order within every stage budget', () => {
    const r = classifyDelay(base({ status: 'ACCEPTED', acceptedAt: at(3), now: at(10) }));
    expect(r).toMatchObject({ is_late: false, primary_reason: 'NO_DELAY', minutes_late: 0, reasons: [] });
  });

  it('flags a pending payment', () => {
    const r = classifyDelay(base({ paymentStatus: 'PENDING', paidAt: null, now: at(25) }));
    expect(r.primary_reason).toBe('PAYMENT_PENDING');
    expect(r.reasons[0]!.overrun_minutes).toBe(15);
  });

  it('flags a restaurant that has not accepted', () => {
    const r = classifyDelay(base({ now: at(16) }));
    expect(r.primary_reason).toBe('RESTAURANT_ACCEPTANCE_DELAY');
    expect(r.reasons[0]!.overrun_minutes).toBe(10);
  });

  it('flags a slow kitchen against its configured prep time', () => {
    const r = classifyDelay(base({ status: 'ACCEPTED', acceptedAt: at(2), now: at(32) }));
    expect(r.primary_reason).toBe('KITCHEN_PREP_DELAY');
    expect(r.reasons[0]!.overrun_minutes).toBe(10); // 30 spent - (15 + 5 grace)
  });

  it('flags missing rider assignment and mentions no-rider dispatch', () => {
    const r = classifyDelay(
      base({ status: 'READY', acceptedAt: at(2), readyAt: at(15), dispatchStatus: 'NO_RIDER', now: at(30) }),
    );
    expect(r.primary_reason).toBe('RIDER_ASSIGNMENT_DELAY');
    expect(r.reasons[0]!.detail).toContain('no eligible rider');
  });

  it('flags a slow pickup and a lost rider signal', () => {
    const r = classifyDelay(
      base({
        status: 'READY',
        acceptedAt: at(2),
        readyAt: at(15),
        assignedAt: at(16),
        riderFixAgeSeconds: 300,
        now: at(40),
      }),
    );
    expect(r.reasons.map((x) => x.code)).toEqual(['RIDER_PICKUP_DELAY', 'RIDER_SIGNAL_LOST']);
    expect(r.primary_reason).toBe('RIDER_PICKUP_DELAY');
  });

  it('computes SLA lateness for a delivered order and attributes slow transit', () => {
    const r = classifyDelay(
      base({
        status: 'DELIVERED',
        acceptedAt: at(2),
        readyAt: at(17),
        assignedAt: at(18),
        pickedUpAt: at(22),
        deliveredAt: at(60),
        now: at(90),
      }),
    );
    expect(r.is_late).toBe(true);
    expect(r.minutes_late).toBe(15); // 60 elapsed - 45 SLA; measured to delivery, not now
    expect(r.primary_reason).toBe('DELIVERY_TRANSIT_DELAY');
    expect(r.reasons[0]!.overrun_minutes).toBe(23); // 38 spent - (10 + 5)
  });

  it('classifies cancelled orders separately', () => {
    const r = classifyDelay(base({ status: 'CANCELLED', cancelledAt: at(5), now: at(60) }));
    expect(r).toMatchObject({ is_late: false, primary_reason: 'ORDER_CANCELLED' });
  });
});

describe('support helpers', () => {
  it('detects question intent', () => {
    expect(detectIntent('Why is my food so late?')).toBe('delay');
    expect(detectIntent('Where is my rider right now')).toBe('location');
    expect(detectIntent('What happened to my order?')).toBe('timeline');
    expect(detectIntent('Is it paid?')).toBe('status');
  });

  const scope = { orderId: '11111111-1111-4111-8111-111111111111', customerId: '22222222-2222-4222-8222-222222222222' };
  const log = [
    { name: 'getCustomerOrder', ok: true, output: { ok: true as const, data: { status: 'READY', lat: 28.6139 } } },
  ];

  it('accepts answers that only use tool facts', () => {
    expect(groundingViolation(`Order ${scope.orderId} is READY.`, log, scope)).toBeNull();
    const paid = [
      { name: 'getCustomerOrder', ok: true, output: { ok: true as const, data: { status: 'READY', total: 1420 } } },
    ];
    expect(groundingViolation('Your order total was ₹1,420 (Rs 1420.00).', paid, scope)).toBeNull();
    expect(groundingViolation('Your order total was ₹142.', paid, scope)).toBe('unsupported_amount');
  });

  it('rejects statuses, ids and coordinates no tool returned', () => {
    expect(groundingViolation('Your order is DELIVERED.', log, scope)).toBe('unsupported_status');
    expect(groundingViolation('See order 33333333-3333-4333-8333-333333333333.', log, scope)).toBe(
      'unknown_identifier',
    );
    expect(groundingViolation('Rider is at 28.7001, 77.1234.', log, scope)).toBe('unsupported_coordinate');
    expect(groundingViolation('Fine.', [], scope)).toBe('no_successful_tool_call');
    expect(groundingViolation('You will get a refund of ₹500.', log, scope)).toBe('unsupported_amount');
    expect(groundingViolation('We will credit 150 rupees to your wallet.', log, scope)).toBe('unsupported_amount');
    expect(groundingViolation('  ', log, scope)).toBe('empty_answer');
  });
});

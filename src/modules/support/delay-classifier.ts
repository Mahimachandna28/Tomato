import type { OrderStatus, PaymentStatus } from '@prisma/client';

/**
 * Deterministic delay classification. Pure function: every number in the
 * result is derived from the order's own timestamps, so the support assistant
 * can cite it without inventing anything.
 */
export type DelayReasonCode =
  | 'PAYMENT_PENDING'
  | 'RESTAURANT_ACCEPTANCE_DELAY'
  | 'KITCHEN_PREP_DELAY'
  | 'RIDER_ASSIGNMENT_DELAY'
  | 'RIDER_PICKUP_DELAY'
  | 'DELIVERY_TRANSIT_DELAY'
  | 'RIDER_SIGNAL_LOST'
  | 'ORDER_CANCELLED'
  | 'NO_DELAY';

export interface DelayReason {
  code: DelayReasonCode;
  stage: string;
  /** Minutes spent beyond the expected duration of the stage. */
  overrun_minutes: number;
  detail: string;
}

export interface DelayInput {
  status: OrderStatus;
  paymentStatus: PaymentStatus;
  dispatchStatus?: string | null;
  createdAt: Date;
  paidAt?: Date | null;
  acceptedAt?: Date | null;
  readyAt?: Date | null;
  assignedAt?: Date | null;
  pickedUpAt?: Date | null;
  deliveredAt?: Date | null;
  cancelledAt?: Date | null;
  prepMinutes: number;
  /** Expected restaurant -> customer travel time. */
  transitMinutes: number;
  /** Age of the assigned rider's last GPS fix; null when unknown/no rider. */
  riderFixAgeSeconds?: number | null;
  riderOfflineAfterSeconds: number;
  slaMinutes: number;
  now: Date;
}

export interface DelayResult {
  is_late: boolean;
  minutes_late: number;
  elapsed_minutes: number;
  sla_minutes: number;
  primary_reason: DelayReasonCode;
  reasons: DelayReason[];
}

/** Expected durations per stage (minutes). Grace windows absorb normal variance. */
export const STAGE_EXPECTATIONS = {
  payment: 10,
  restaurantAcceptance: 5,
  kitchenGrace: 5,
  riderAssignment: 5,
  riderPickup: 10,
  transitGrace: 5,
} as const;

const minutes = (ms: number) => ms / 60_000;
const round1 = (n: number) => Math.round(n * 10) / 10;

export function classifyDelay(i: DelayInput): DelayResult {
  const now = i.now.getTime();
  const end = i.deliveredAt ?? i.cancelledAt ?? null;
  const elapsed = minutes((end ? end.getTime() : now) - i.createdAt.getTime());
  const minutesLate = Math.max(0, elapsed - i.slaMinutes);

  if (i.status === 'CANCELLED') {
    return {
      is_late: false,
      minutes_late: 0,
      elapsed_minutes: round1(elapsed),
      sla_minutes: i.slaMinutes,
      primary_reason: 'ORDER_CANCELLED',
      reasons: [
        { code: 'ORDER_CANCELLED', stage: 'cancelled', overrun_minutes: 0, detail: 'The order was cancelled.' },
      ],
    };
  }

  const reasons: DelayReason[] = [];
  const stage = (
    code: DelayReasonCode,
    name: string,
    start: Date | null | undefined,
    stop: Date | null | undefined,
    active: boolean,
    expected: number,
    detail: (overrun: number, spent: number) => string,
  ) => {
    if (!start) return;
    const finish = stop ? stop.getTime() : active ? now : null;
    if (finish === null) return;
    const spent = Math.max(0, minutes(finish - start.getTime()));
    const overrun = spent - expected;
    if (overrun > 0)
      reasons.push({ code, stage: name, overrun_minutes: round1(overrun), detail: detail(overrun, spent) });
  };

  const paid = i.paymentStatus === 'SUCCEEDED';
  stage(
    'PAYMENT_PENDING',
    'payment',
    i.createdAt,
    i.paidAt,
    i.status === 'PLACED' && !paid,
    STAGE_EXPECTATIONS.payment,
    (_o, s) => `Payment ${paid ? 'took' : 'has been pending for'} ${round1(s)} min.`,
  );
  stage(
    'RESTAURANT_ACCEPTANCE_DELAY',
    'restaurant_acceptance',
    i.paidAt,
    i.acceptedAt,
    i.status === 'PLACED' && paid,
    STAGE_EXPECTATIONS.restaurantAcceptance,
    (_o, s) => `Restaurant ${i.acceptedAt ? 'took' : 'has not accepted after'} ${round1(s)} min.`,
  );
  stage(
    'KITCHEN_PREP_DELAY',
    'kitchen',
    i.acceptedAt,
    i.readyAt,
    i.status === 'ACCEPTED',
    i.prepMinutes + STAGE_EXPECTATIONS.kitchenGrace,
    (_o, s) =>
      `Preparation ${i.readyAt ? 'took' : 'has taken'} ${round1(s)} min against ~${i.prepMinutes} min expected.`,
  );
  stage(
    'RIDER_ASSIGNMENT_DELAY',
    'rider_assignment',
    i.readyAt,
    i.assignedAt,
    i.status === 'READY' && !i.assignedAt,
    STAGE_EXPECTATIONS.riderAssignment,
    (_o, s) =>
      `No rider ${i.assignedAt ? 'was assigned for' : 'has been assigned after'} ${round1(s)} min` +
      (i.dispatchStatus === 'NO_RIDER' ? ' (no eligible rider nearby).' : '.'),
  );
  const pickupStart =
    i.assignedAt && i.readyAt ? new Date(Math.max(i.assignedAt.getTime(), i.readyAt.getTime())) : null;
  stage(
    'RIDER_PICKUP_DELAY',
    'rider_pickup',
    pickupStart,
    i.pickedUpAt,
    i.status === 'READY' && !!i.assignedAt,
    STAGE_EXPECTATIONS.riderPickup,
    (_o, s) => `Rider pickup ${i.pickedUpAt ? 'took' : 'has taken'} ${round1(s)} min.`,
  );
  stage(
    'DELIVERY_TRANSIT_DELAY',
    'transit',
    i.pickedUpAt,
    i.deliveredAt,
    i.status === 'PICKED_UP',
    i.transitMinutes + STAGE_EXPECTATIONS.transitGrace,
    (_o, s) =>
      `Transit ${i.deliveredAt ? 'took' : 'has taken'} ${round1(s)} min against ~${round1(i.transitMinutes)} min expected.`,
  );

  const inRiderHands = i.status === 'PICKED_UP' || (i.status === 'READY' && !!i.assignedAt);
  if (inRiderHands && typeof i.riderFixAgeSeconds === 'number' && i.riderFixAgeSeconds > i.riderOfflineAfterSeconds) {
    reasons.push({
      code: 'RIDER_SIGNAL_LOST',
      stage: i.status === 'PICKED_UP' ? 'transit' : 'rider_pickup',
      overrun_minutes: round1(minutes(i.riderFixAgeSeconds * 1000)),
      detail: `Rider location has not updated for ${Math.round(i.riderFixAgeSeconds)} s.`,
    });
  }

  reasons.sort((a, b) => b.overrun_minutes - a.overrun_minutes);
  const isLate = minutesLate > 0 || reasons.length > 0;
  return {
    is_late: isLate,
    minutes_late: round1(minutesLate),
    elapsed_minutes: round1(elapsed),
    sla_minutes: i.slaMinutes,
    primary_reason: reasons[0]?.code ?? 'NO_DELAY',
    reasons,
  };
}

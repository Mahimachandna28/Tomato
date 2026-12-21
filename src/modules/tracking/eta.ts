import type { OrderStatus } from '@prisma/client';
import { haversineKm, type Point } from '../../common/utils/geo';

/**
 * Practical distance-based ETA. It is an estimate, not a promise:
 *  - straight-line (haversine) distance x ROAD_DISTANCE_FACTOR approximates road distance
 *  - constant average rider speed; no live traffic, signals, weather or parking
 *  - restaurant prep time is the restaurant's configured average
 *  - before a rider is assigned, an assignment wait + approach leg is assumed
 */
export interface EtaConfig {
  speedKmph: number;
  roadFactor: number;
  handoverMinutes: number;
  assignmentWaitMinutes: number;
  /** Assumed rider approach distance (km) when no rider is assigned yet. */
  assumedApproachKm: number;
  /** Fixes older than this are treated as stale (lower confidence). */
  staleFixSeconds: number;
}

export const DEFAULT_ETA_CONFIG: EtaConfig = {
  speedKmph: 20,
  roadFactor: 1.3,
  handoverMinutes: 2,
  assignmentWaitMinutes: 2,
  assumedApproachKm: 1.5,
  staleFixSeconds: 60,
};

export interface EtaInput {
  status: OrderStatus;
  restaurant: Point;
  dropoff: Point;
  riderFix?: (Point & { ts: number }) | null;
  riderAssigned: boolean;
  prepMinutes: number;
  acceptedAt?: Date | null;
  now: Date;
}

export interface EtaResult {
  eta_seconds: number | null;
  eta_at: string | null;
  remaining_km: number | null;
  stage:
    | 'awaiting_acceptance'
    | 'preparing'
    | 'awaiting_rider'
    | 'rider_to_restaurant'
    | 'rider_to_customer'
    | 'delivered'
    | 'cancelled';
  confidence: 'low' | 'medium' | 'high';
  components: Record<string, number>;
  disclaimer: string;
}

const DISCLAIMER = 'Estimate based on straight-line distance and average rider speed; not a guaranteed arrival time.';

export function travelSeconds(km: number, cfg: EtaConfig): number {
  return ((km * cfg.roadFactor) / cfg.speedKmph) * 3600;
}

export function computeEta(input: EtaInput, cfg: EtaConfig = DEFAULT_ETA_CONFIG): EtaResult {
  const now = input.now.getTime();
  const finish = (
    stage: EtaResult['stage'],
    components: Record<string, number>,
    remainingKm: number,
    confidence: EtaResult['confidence'],
  ): EtaResult => {
    const secs = Math.max(0, Math.round(Object.values(components).reduce((a, b) => a + b, 0)));
    return {
      eta_seconds: secs,
      eta_at: new Date(now + secs * 1000).toISOString(),
      remaining_km: Number(remainingKm.toFixed(3)),
      stage,
      confidence,
      components: Object.fromEntries(Object.entries(components).map(([k, v]) => [k, Math.round(v)])),
      disclaimer: DISCLAIMER,
    };
  };

  if (input.status === 'DELIVERED') {
    return {
      eta_seconds: 0,
      eta_at: input.now.toISOString(),
      remaining_km: 0,
      stage: 'delivered',
      confidence: 'high',
      components: {},
      disclaimer: DISCLAIMER,
    };
  }
  if (input.status === 'CANCELLED') {
    return {
      eta_seconds: null,
      eta_at: null,
      remaining_km: null,
      stage: 'cancelled',
      confidence: 'high',
      components: {},
      disclaimer: DISCLAIMER,
    };
  }

  const fix = input.riderFix ?? null;
  const fresh = fix !== null && now - fix.ts <= cfg.staleFixSeconds * 1000;
  const restToDrop = haversineKm(input.restaurant, input.dropoff);
  const prepTotal = input.prepMinutes * 60;
  const handover = cfg.handoverMinutes * 60;

  if (input.status === 'PICKED_UP') {
    if (fix) {
      const km = haversineKm(fix, input.dropoff);
      return finish('rider_to_customer', { travel_to_customer: travelSeconds(km, cfg) }, km, fresh ? 'high' : 'medium');
    }
    return finish('rider_to_customer', { travel_to_customer: travelSeconds(restToDrop, cfg) }, restToDrop, 'low');
  }

  // Remaining preparation time (PLACED/ACCEPTED); READY means food is waiting.
  let prepRemaining = 0;
  if (input.status === 'PLACED') prepRemaining = prepTotal;
  if (input.status === 'ACCEPTED') {
    const started = input.acceptedAt ? input.acceptedAt.getTime() : now;
    // An overdue kitchen still needs some time: floor at 2 minutes.
    prepRemaining = Math.max(120, prepTotal - (now - started) / 1000);
  }

  if (input.riderAssigned && fix) {
    const approach = haversineKm(fix, input.restaurant);
    const approachSecs = travelSeconds(approach, cfg);
    return finish(
      'rider_to_restaurant',
      {
        rider_to_restaurant: Math.max(approachSecs, prepRemaining),
        handover,
        travel_to_customer: travelSeconds(restToDrop, cfg),
      },
      approach + restToDrop,
      fresh ? 'medium' : 'low',
    );
  }

  const assumedApproach = travelSeconds(cfg.assumedApproachKm, cfg);
  const components: Record<string, number> = {
    ...(input.riderAssigned ? {} : { rider_assignment: cfg.assignmentWaitMinutes * 60 }),
    rider_to_restaurant: Math.max(assumedApproach, prepRemaining),
    handover,
    travel_to_customer: travelSeconds(restToDrop, cfg),
  };
  const stage: EtaResult['stage'] =
    input.status === 'PLACED' ? 'awaiting_acceptance' : input.status === 'ACCEPTED' ? 'preparing' : 'awaiting_rider';
  return finish(stage, components, restToDrop, 'low');
}

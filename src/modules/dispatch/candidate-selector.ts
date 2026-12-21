import { env } from '../../config/env';
import { boundingBox, type Point } from '../../common/utils/geo';
import { locationStore } from '../riders/location.store';
import { dispatchRepository } from './dispatch.repository';
import {
  computeSurge,
  hasFreeSlot,
  rankCandidates,
  type BatchRules,
  type Candidate,
  type CarriedOrder,
  type RankedCandidate,
  type SurgeInfo,
} from './scoring';

export interface SelectionContext {
  orderId: string;
  pickup: Point;
  dropoff: Point;
  excluded: Set<string>;
}

export interface Selection {
  ranked: RankedCandidate[];
  radiusKm: number;
  nearbyOnline: number;
  surge: SurgeInfo | null;
}

/** Search radii, expanding up to DISPATCH_MAX_RADIUS_KM. */
export function searchRadii(base = env.DISPATCH_RADIUS_KM, max = env.DISPATCH_MAX_RADIUS_KM): number[] {
  const radii = [base, base * 2, max].filter((r) => r <= max);
  return [...new Set(radii)].sort((a, b) => a - b);
}

export const batchRules = (): BatchRules => ({
  maxPickupKm: env.BATCH_MAX_PICKUP_DISTANCE_KM,
  maxDropKm: env.BATCH_MAX_DROP_DISTANCE_KM,
  maxDetourKm: env.BATCH_MAX_DETOUR_KM,
  maxWaitSeconds: env.BATCH_MAX_WAIT_SECONDS,
});

/**
 * 1. Redis GEOSEARCH for online riders near the restaurant (expanding rings).
 * 2. Verify availability/capacity against PostgreSQL (authoritative).
 * 3. Load the carried order of single-order riders (batching) and local
 *    demand vs supply (surge).
 * 4. Rank eligible riders.
 */
export async function selectCandidates(ctx: SelectionContext): Promise<Selection> {
  let nearbyOnline = 0;
  let lastRadius = env.DISPATCH_RADIUS_KM;
  for (const radiusKm of searchRadii()) {
    lastRadius = radiusKm;
    const nearby = (
      await locationStore.findNearby(ctx.pickup.lat, ctx.pickup.lng, radiusKm, env.DISPATCH_CANDIDATE_LIMIT)
    ).filter((n) => !ctx.excluded.has(n.riderId));
    nearbyOnline = nearby.length;
    if (nearby.length === 0) continue;
    const avail = await dispatchRepository.availability(nearby.map((n) => n.riderId));
    const byId = new Map(avail.map((a) => [a.id, a]));
    const candidates: Candidate[] = [];
    for (const n of nearby) {
      const a = byId.get(n.riderId);
      if (!a) continue;
      candidates.push({
        riderId: n.riderId,
        distanceKm: n.distanceKm,
        activeCount: a.active_count,
        capacity: a.capacity,
        pendingOffers: a.pending,
      });
    }
    const eligible = candidates.filter(hasFreeSlot);
    if (eligible.length === 0) continue;

    if (env.BATCHING_ENABLED) {
      const single = eligible.filter((c) => c.activeCount === 1).map((c) => c.riderId);
      const carried = new Map<string, CarriedOrder>();
      for (const row of await dispatchRepository.carriedOrders(single)) {
        carried.set(row.rider_id, {
          orderId: row.order_id,
          status: row.status,
          batchId: row.batch_id,
          assignedAt: row.assigned_at,
          pickup: { lat: row.pickup_lat, lng: row.pickup_lng },
          dropoff: { lat: row.delivery_lat, lng: row.delivery_lng },
        });
      }
      for (const c of eligible) c.carried = carried.get(c.riderId) ?? null;
    }

    const demand = await dispatchRepository.unassignedReadyNear(boundingBox(ctx.pickup, radiusKm));
    const surge = computeSurge(Math.max(1, demand), eligible.length, env.SURGE_RATIO_THRESHOLD, env.SURGE_ENABLED);
    const ranked = rankCandidates(eligible, ctx.pickup, ctx.dropoff, {
      batching: env.BATCHING_ENABLED,
      rules: batchRules(),
      surge,
      now: new Date(),
    });
    if (ranked.length > 0) return { ranked, radiusKm, nearbyOnline, surge };
  }
  return { ranked: [], radiusKm: lastRadius, nearbyOnline, surge: null };
}

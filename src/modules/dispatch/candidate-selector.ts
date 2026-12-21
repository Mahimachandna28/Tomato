import { env } from '../../config/env';
import type { Point } from '../../common/utils/geo';
import { locationStore } from '../riders/location.store';
import { dispatchRepository } from './dispatch.repository';
import { rankByDistance, type Candidate, type RankedCandidate } from './scoring';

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
}

/** Search radii, expanding up to DISPATCH_MAX_RADIUS_KM. */
export function searchRadii(base = env.DISPATCH_RADIUS_KM, max = env.DISPATCH_MAX_RADIUS_KM): number[] {
  const radii = [base, base * 2, max].filter((r) => r <= max);
  return [...new Set(radii)].sort((a, b) => a - b);
}

/**
 * 1. Redis GEOSEARCH for online riders near the restaurant (expanding rings).
 * 2. Verify availability/capacity against PostgreSQL (authoritative).
 * 3. Rank eligible riders.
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
    const ranked = rankByDistance(candidates);
    if (ranked.length > 0) return { ranked, radiusKm, nearbyOnline };
  }
  return { ranked: [], radiusKm: lastRadius, nearbyOnline };
}

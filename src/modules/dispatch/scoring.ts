import { haversineKm, type Point } from '../../common/utils/geo';

/**
 * Candidate ranking. Pure functions (unit-tested). Correctness (capacity,
 * single assignment) never depends on ranking — only on the database
 * transactions in offer creation and acceptance.
 */

/** The single order a rider is currently carrying (only loaded when active_count = 1). */
export interface CarriedOrder {
  orderId: string;
  status: string;
  batchId: string | null;
  pickup: Point;
  dropoff: Point;
  assignedAt: Date | null;
}

export interface Candidate {
  riderId: string;
  /** Straight-line distance rider -> restaurant (km). */
  distanceKm: number;
  activeCount: number;
  capacity: number;
  pendingOffers: number;
  carried?: CarriedOrder | null;
}

export interface RankedCandidate extends Candidate {
  score: number;
  batchWithOrderId?: string;
  detourKm?: number;
  surgeLevel?: number;
  reasons: string[];
}

export interface BatchRules {
  maxPickupKm: number;
  maxDropKm: number;
  maxDetourKm: number;
  maxWaitSeconds: number;
}

export interface SurgeInfo {
  /** READY, unassigned orders near the pickup (including this one). */
  demand: number;
  /** Nearby online riders with a free slot. */
  supply: number;
  ratio: number;
  active: boolean;
}

export interface RankOptions {
  batching: boolean;
  rules: BatchRules;
  surge: SurgeInfo;
  now: Date;
}

/** Score units are km-equivalents (lower is better). */
export const WEIGHTS = {
  /** Each order already carried costs this much (spreads load when supply is fine). */
  loadPenaltyKm: 0.4,
  /** Batched offers are scored by detour x this factor. */
  batchDetourFactor: 0.75,
  /** During surge batching is preferred harder (frees solo riders for other orders). */
  surgeBatchDetourFactor: 0.25,
  /** During surge load matters less than getting food moving. */
  surgeLoadPenaltyKm: 0.1,
  /** Extra cost for a loaded rider whose current order cannot be batched with this one. */
  unbatchedLoadKm: 2,
} as const;

/** A rider can take an offer only if reserved + offered slots stay below capacity. */
export function hasFreeSlot(c: Pick<Candidate, 'activeCount' | 'capacity' | 'pendingOffers'>): boolean {
  return c.activeCount + c.pendingOffers < c.capacity;
}

export function computeSurge(demand: number, supply: number, threshold: number, enabled = true): SurgeInfo {
  const ratio = demand / Math.max(1, supply);
  return { demand, supply, ratio: Number(ratio.toFixed(2)), active: enabled && ratio >= threshold };
}

/**
 * Whether a new order (pickup B, drop B) can ride along with the carried order A.
 * Detour = (A pickup -> B pickup -> best drop order) - (A pickup -> A drop).
 */
export function batchCompatibility(
  newPickup: Point,
  newDropoff: Point,
  carried: CarriedOrder,
  rules: BatchRules,
  now: Date,
): { ok: true; detourKm: number } | { ok: false; reason: string } {
  if (carried.status !== 'READY') return { ok: false, reason: 'carried_not_ready' };
  if (carried.batchId) return { ok: false, reason: 'already_batched' };
  if (!carried.assignedAt) return { ok: false, reason: 'not_assigned' };
  if ((now.getTime() - carried.assignedAt.getTime()) / 1000 > rules.maxWaitSeconds)
    return { ok: false, reason: 'wait_exceeded' };
  const pickupGap = haversineKm(carried.pickup, newPickup);
  if (pickupGap > rules.maxPickupKm) return { ok: false, reason: 'pickup_too_far' };
  const dropGap = haversineKm(carried.dropoff, newDropoff);
  if (dropGap > rules.maxDropKm) return { ok: false, reason: 'drop_too_far' };
  const solo = haversineKm(carried.pickup, carried.dropoff);
  const viaA = haversineKm(newPickup, carried.dropoff) + dropGap; // drop A first, then B
  const viaB = haversineKm(newPickup, newDropoff) + dropGap; // drop B first, then A
  const batched = pickupGap + Math.min(viaA, viaB);
  const detourKm = Math.max(0, batched - solo);
  if (detourKm > rules.maxDetourKm) return { ok: false, reason: 'detour_too_long' };
  return { ok: true, detourKm: Number(detourKm.toFixed(3)) };
}

/** Nearest first; ties broken by lighter load, then id for determinism. */
export function rankByDistance(cands: Candidate[]): RankedCandidate[] {
  return cands
    .filter(hasFreeSlot)
    .map((c) => ({ ...c, score: c.distanceKm, reasons: ['distance'] }))
    .sort(byScore);
}

function byScore(a: RankedCandidate, b: RankedCandidate): number {
  return a.score - b.score || a.activeCount - b.activeCount || a.riderId.localeCompare(b.riderId);
}

/**
 * Full ranking: distance + load penalty, batch-compatible riders scored by
 * detour, and surge shifting the balance toward batching. Loaded riders
 * whose order cannot be batched rank behind idle riders.
 */
export function rankCandidates(
  cands: Candidate[],
  pickup: Point,
  dropoff: Point,
  opts: RankOptions,
): RankedCandidate[] {
  const surgeLevel = opts.surge.ratio;
  const loadPenalty = opts.surge.active ? WEIGHTS.surgeLoadPenaltyKm : WEIGHTS.loadPenaltyKm;
  const batchFactor = opts.surge.active ? WEIGHTS.surgeBatchDetourFactor : WEIGHTS.batchDetourFactor;
  const out: RankedCandidate[] = [];
  for (const c of cands) {
    if (!hasFreeSlot(c)) continue;
    const reasons: string[] = [];
    if (opts.surge.active) reasons.push('surge');
    if (c.activeCount === 0) {
      out.push({ ...c, score: c.distanceKm, surgeLevel, reasons: [...reasons, 'distance'] });
      continue;
    }
    if (opts.batching && c.activeCount === 1 && c.carried) {
      const fit = batchCompatibility(pickup, dropoff, c.carried, opts.rules, opts.now);
      if (fit.ok) {
        out.push({
          ...c,
          score: fit.detourKm * batchFactor + c.distanceKm * 0.1,
          batchWithOrderId: c.carried.orderId,
          detourKm: fit.detourKm,
          surgeLevel,
          reasons: [...reasons, 'batch'],
        });
        continue;
      }
    }
    // Loaded but not batchable: still eligible (capacity allows it) but ranked
    // behind idle riders so their current order is not delayed needlessly.
    out.push({
      ...c,
      score: c.distanceKm + loadPenalty * c.activeCount + WEIGHTS.unbatchedLoadKm,
      surgeLevel,
      reasons: [...reasons, 'distance', 'loaded'],
    });
  }
  return out.sort(byScore);
}

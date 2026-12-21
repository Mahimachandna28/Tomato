/**
 * Candidate ranking. Pure functions (unit-tested). Correctness (capacity,
 * single assignment) never depends on ranking — only on the database
 * transactions in offer creation and acceptance.
 */
export interface Candidate {
  riderId: string;
  /** Straight-line distance rider -> restaurant (km). */
  distanceKm: number;
  activeCount: number;
  capacity: number;
  pendingOffers: number;
}

export interface RankedCandidate extends Candidate {
  score: number;
  batchWithOrderId?: string;
  reasons: string[];
}

/** A rider can take an offer only if reserved + offered slots stay below capacity. */
export function hasFreeSlot(c: Pick<Candidate, 'activeCount' | 'capacity' | 'pendingOffers'>): boolean {
  return c.activeCount + c.pendingOffers < c.capacity;
}

/** Nearest first; ties broken by lighter load, then id for determinism. */
export function rankByDistance(cands: Candidate[]): RankedCandidate[] {
  return cands
    .filter(hasFreeSlot)
    .map((c) => ({ ...c, score: c.distanceKm, reasons: ['distance'] }))
    .sort((a, b) => a.score - b.score || a.activeCount - b.activeCount || a.riderId.localeCompare(b.riderId));
}

import { describe, expect, it } from 'vitest';
import {
  batchCompatibility,
  computeSurge,
  hasFreeSlot,
  rankCandidates,
  type BatchRules,
  type Candidate,
  type CarriedOrder,
} from '../../src/modules/dispatch/scoring';

const now = new Date('2026-01-01T12:00:00Z');
const rules: BatchRules = { maxPickupKm: 0.5, maxDropKm: 3, maxDetourKm: 3, maxWaitSeconds: 300 };
const A = { lat: 28.6139, lng: 77.209 };
const B = { lat: 28.6157, lng: 77.209 }; // ~200 m from A
const DROP = { lat: 28.6239, lng: 77.219 };
const carried = (over: Partial<CarriedOrder> = {}): CarriedOrder => ({
  orderId: 'order-a',
  status: 'READY',
  batchId: null,
  pickup: A,
  dropoff: DROP,
  assignedAt: new Date(now.getTime() - 60_000),
  ...over,
});
const cand = (riderId: string, distanceKm: number, over: Partial<Candidate> = {}): Candidate => ({
  riderId,
  distanceKm,
  activeCount: 0,
  capacity: 2,
  pendingOffers: 0,
  ...over,
});
const calm = computeSurge(1, 5, 1.5);
const surging = computeSurge(8, 2, 1.5);

describe('capacity and surge', () => {
  it('counts pending offers as tentative load', () => {
    expect(hasFreeSlot({ activeCount: 1, pendingOffers: 0, capacity: 2 })).toBe(true);
    expect(hasFreeSlot({ activeCount: 1, pendingOffers: 1, capacity: 2 })).toBe(false);
    expect(hasFreeSlot({ activeCount: 2, pendingOffers: 0, capacity: 2 })).toBe(false);
  });

  it('computes demand/supply ratio and threshold', () => {
    expect(computeSurge(3, 2, 1.5)).toEqual({ demand: 3, supply: 2, ratio: 1.5, active: true });
    expect(computeSurge(2, 2, 1.5).active).toBe(false);
    expect(computeSurge(5, 0, 1.5)).toMatchObject({ ratio: 5, active: true }); // no supply
    expect(computeSurge(9, 1, 1.5, false).active).toBe(false); // disabled
  });
});

describe('batchCompatibility', () => {
  it('accepts a nearby pickup heading the same way with a small detour', () => {
    const r = batchCompatibility(B, DROP, carried(), rules, now);
    expect(r.ok).toBe(true);
    if (r.ok) expect(r.detourKm).toBeLessThan(0.5);
  });

  it.each([
    [{ status: 'PICKED_UP' }, B, DROP, 'carried_not_ready'],
    [{ batchId: 'b1' }, B, DROP, 'already_batched'],
    [{ assignedAt: new Date(now.getTime() - 301_000) }, B, DROP, 'wait_exceeded'],
    [{}, { lat: 28.6239, lng: 77.209 }, DROP, 'pickup_too_far'],
    [{}, B, { lat: 28.58, lng: 77.209 }, 'drop_too_far'],
  ] as const)('rejects %j', (over, pickup, drop, reason) => {
    expect(batchCompatibility(pickup, drop, carried(over), rules, now)).toEqual({ ok: false, reason });
  });

  it('rejects detours beyond the limit', () => {
    const r = batchCompatibility(B, { lat: 28.6239, lng: 77.235 }, carried(), { ...rules, maxDetourKm: 0.5 }, now);
    expect(r).toEqual({ ok: false, reason: 'detour_too_long' });
  });
});

describe('rankCandidates', () => {
  const opts = { batching: true, rules, surge: calm, now };

  it('ranks idle riders by distance and skips full riders', () => {
    const ranked = rankCandidates(
      [cand('far', 2), cand('near', 0.5), cand('full', 0.1, { activeCount: 1, pendingOffers: 1 })],
      B,
      DROP,
      opts,
    );
    expect(ranked.map((r) => r.riderId)).toEqual(['near', 'far']);
  });

  it('prefers a batch-compatible rider at the restaurant over a farther idle rider', () => {
    const ranked = rankCandidates(
      [cand('idle', 1.3), cand('carrying', 0.1, { activeCount: 1, carried: carried() })],
      B,
      DROP,
      opts,
    );
    expect(ranked[0]).toMatchObject({ riderId: 'carrying', batchWithOrderId: 'order-a', reasons: ['batch'] });
    expect(ranked[0]!.detourKm).toBeGreaterThan(0);
  });

  it('ranks a loaded rider whose order is not batchable behind idle riders', () => {
    const ranked = rankCandidates(
      [cand('idle', 1.3), cand('loaded', 0.1, { activeCount: 1, carried: carried({ status: 'PICKED_UP' }) })],
      B,
      DROP,
      opts,
    );
    expect(ranked.map((r) => r.riderId)).toEqual(['idle', 'loaded']);
    expect(ranked[1]!.batchWithOrderId).toBeUndefined();
  });

  it('does not batch when batching is disabled', () => {
    const ranked = rankCandidates(
      [cand('idle', 1.3), cand('carrying', 0.1, { activeCount: 1, carried: carried() })],
      B,
      DROP,
      { ...opts, batching: false },
    );
    expect(ranked[0]!.riderId).toBe('idle');
    expect(ranked.every((r) => !r.batchWithOrderId)).toBe(true);
  });

  it('surge shifts the choice toward batching', () => {
    // A carried order whose batch detour is moderate (~0.5 km).
    const c = carried({ dropoff: { lat: 28.6239, lng: 77.224 } });
    const drop = { lat: 28.6239, lng: 77.219 };
    const fit = batchCompatibility(B, drop, c, rules, now);
    expect(fit.ok).toBe(true);
    const detour = fit.ok ? fit.detourKm : 0;
    const idleDistance = detour * 0.5 + 0.05; // between surge and calm batch scores
    const cands = [cand('idle', idleDistance), cand('carrying', 0.1, { activeCount: 1, carried: c })];

    expect(rankCandidates(cands, B, drop, opts)[0]!.riderId).toBe('idle');
    const hot = rankCandidates(cands, B, drop, { ...opts, surge: surging });
    expect(hot[0]).toMatchObject({ riderId: 'carrying', surgeLevel: 4 });
    expect(hot[0]!.reasons).toEqual(['surge', 'batch']);
  });
});

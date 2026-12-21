import { describe, expect, it } from 'vitest';
import { computeEta, DEFAULT_ETA_CONFIG, travelSeconds } from '../../src/modules/tracking/eta';
import { haversineKm } from '../../src/common/utils/geo';

const REST = { lat: 28.6139, lng: 77.209 };
const DROP = { lat: 28.6339, lng: 77.209 }; // ~2.22 km north
const now = new Date('2026-01-01T12:00:00Z');

describe('distance calculations', () => {
  it('haversine matches known distances', () => {
    expect(haversineKm(REST, DROP)).toBeCloseTo(2.224, 2);
    expect(haversineKm(REST, REST)).toBe(0);
    // Delhi -> Mumbai ~ 1150 km
    expect(haversineKm(REST, { lat: 19.076, lng: 72.8777 })).toBeGreaterThan(1100);
    expect(haversineKm(REST, { lat: 19.076, lng: 72.8777 })).toBeLessThan(1200);
  });

  it('travel time = distance x road factor / speed', () => {
    expect(travelSeconds(10, { ...DEFAULT_ETA_CONFIG, roadFactor: 1, speedKmph: 20 })).toBe(1800);
    expect(travelSeconds(1, DEFAULT_ETA_CONFIG)).toBeCloseTo(234, 0);
  });
});

describe('ETA engine', () => {
  it('picked up: rider -> customer only, high confidence with a fresh fix', () => {
    const eta = computeEta({
      status: 'PICKED_UP',
      restaurant: REST,
      dropoff: DROP,
      riderFix: { ...REST, ts: now.getTime() - 5_000 },
      riderAssigned: true,
      prepMinutes: 15,
      now,
    });
    expect(eta.stage).toBe('rider_to_customer');
    expect(eta.confidence).toBe('high');
    expect(eta.eta_seconds).toBe(Math.round(travelSeconds(haversineKm(REST, DROP), DEFAULT_ETA_CONFIG)));
    expect(eta.disclaimer).toMatch(/not a guaranteed/);
  });

  it('decreases as the rider approaches the customer', () => {
    const far = computeEta({
      status: 'PICKED_UP',
      restaurant: REST,
      dropoff: DROP,
      riderFix: { ...REST, ts: now.getTime() },
      riderAssigned: true,
      prepMinutes: 15,
      now,
    });
    const mid = { lat: (REST.lat + DROP.lat) / 2, lng: REST.lng };
    const near = computeEta({
      status: 'PICKED_UP',
      restaurant: REST,
      dropoff: DROP,
      riderFix: { ...mid, ts: now.getTime() },
      riderAssigned: true,
      prepMinutes: 15,
      now,
    });
    expect(near.eta_seconds!).toBeLessThan(far.eta_seconds!);
    expect(near.remaining_km!).toBeCloseTo(far.remaining_km! / 2, 1);
  });

  it('assigned rider heading to restaurant includes approach, handover and delivery leg', () => {
    const fix = { lat: REST.lat - 0.01, lng: REST.lng, ts: now.getTime() };
    const eta = computeEta({
      status: 'READY',
      restaurant: REST,
      dropoff: DROP,
      riderFix: fix,
      riderAssigned: true,
      prepMinutes: 15,
      now,
    });
    expect(eta.stage).toBe('rider_to_restaurant');
    expect(Object.keys(eta.components)).toEqual(['rider_to_restaurant', 'handover', 'travel_to_customer']);
    expect(eta.eta_seconds!).toBeGreaterThan(travelSeconds(haversineKm(REST, DROP), DEFAULT_ETA_CONFIG));
  });

  it('accounts for remaining preparation time before READY', () => {
    const acceptedAt = new Date(now.getTime() - 5 * 60_000);
    const eta = computeEta({
      status: 'ACCEPTED',
      restaurant: REST,
      dropoff: DROP,
      riderAssigned: false,
      prepMinutes: 15,
      acceptedAt,
      now,
    });
    expect(eta.stage).toBe('preparing');
    expect(eta.components.rider_to_restaurant).toBe(600); // 10 min of prep left dominates the approach
    expect(eta.confidence).toBe('low');
  });

  it('stale rider fix lowers confidence; terminal states', () => {
    const stale = computeEta({
      status: 'PICKED_UP',
      restaurant: REST,
      dropoff: DROP,
      riderFix: { ...REST, ts: now.getTime() - 120_000 },
      riderAssigned: true,
      prepMinutes: 15,
      now,
    });
    expect(stale.confidence).toBe('medium');
    expect(
      computeEta({ status: 'DELIVERED', restaurant: REST, dropoff: DROP, riderAssigned: true, prepMinutes: 15, now })
        .eta_seconds,
    ).toBe(0);
    expect(
      computeEta({ status: 'CANCELLED', restaurant: REST, dropoff: DROP, riderAssigned: false, prepMinutes: 15, now })
        .eta_seconds,
    ).toBeNull();
  });
});

import { AppError } from '../../common/errors/app-error';
import type { AuthContext } from '../../common/types/auth';
import { eventBus } from '../../common/utils/event-bus';
import { metrics } from '../../common/utils/metrics';
import { prisma } from '../../database/prisma';
import { locationStore } from './location.store';
import type { LocationPing } from './riders.schemas';

export const ridersService = {
  /**
   * Hot path for GPS pings (every ~5s per rider). One Redis round trip; the
   * database is touched only when the rider transitions offline -> online.
   */
  async recordLocation(ctx: AuthContext, riderId: string, ping: LocationPing) {
    if (ctx.role !== 'rider' || ctx.actorId !== riderId) {
      throw AppError.forbidden('Riders can only update their own location', 'FORBIDDEN_OWNERSHIP');
    }
    const result = await locationStore.recordPing(riderId, ping.lat, ping.lng, {
      heading: ping.heading,
      speed: ping.speed,
    });
    metrics.locationPings.inc();
    if (result.cameOnline) {
      const updated = await prisma.rider.updateMany({
        where: { id: riderId },
        data: { status: 'ONLINE', lastSeenAt: new Date(result.ts), lastLat: ping.lat, lastLng: ping.lng },
      });
      if (updated.count === 0) throw AppError.notFound('Rider not found', 'RIDER_NOT_FOUND');
    }
    eventBus.riderLocation.emit({ riderId, lat: ping.lat, lng: ping.lng, ts: result.ts });
    return {
      rider_id: riderId,
      lat: ping.lat,
      lng: ping.lng,
      online: true,
      recorded_at: new Date(result.ts).toISOString(),
    };
  },

  /**
   * Offline detection: riders silent for RIDER_OFFLINE_AFTER_SECONDS are
   * removed from the GEO index (so dispatch can no longer find them) and
   * marked OFFLINE in PostgreSQL. Dispatch also filters by last-seen at query
   * time, so correctness does not depend on how often this sweep runs.
   */
  async markStaleRidersOffline(): Promise<string[]> {
    const stale = await locationStore.sweepOffline();
    if (stale.length === 0) return stale;
    await prisma.rider.updateMany({ where: { id: { in: stale }, status: 'ONLINE' }, data: { status: 'OFFLINE' } });
    metrics.ridersMarkedOffline.inc(stale.length);
    return stale;
  },

  async getProfile(riderId: string) {
    const rider = await prisma.rider.findUnique({ where: { id: riderId } });
    if (!rider) throw AppError.notFound('Rider not found', 'RIDER_NOT_FOUND');
    const [fix, online] = await Promise.all([locationStore.getFix(riderId), locationStore.isOnline(riderId)]);
    return {
      id: rider.id,
      name: rider.name,
      capacity: rider.capacity,
      active_count: rider.activeCount,
      available_capacity: rider.capacity - rider.activeCount,
      status: online ? 'ONLINE' : 'OFFLINE',
      location: fix ? { lat: fix.lat, lng: fix.lng, recorded_at: new Date(fix.ts).toISOString() } : null,
    };
  },

  async nearby(lat: number, lng: number, radiusKm: number, limit: number) {
    const found = await locationStore.findNearby(lat, lng, radiusKm, limit);
    return found.map((r) => ({
      rider_id: r.riderId,
      distance_km: Number(r.distanceKm.toFixed(3)),
      last_seen_at: new Date(r.lastSeenMs).toISOString(),
    }));
  },
};

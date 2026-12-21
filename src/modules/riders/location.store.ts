import type Redis from 'ioredis';
import { env } from '../../config/env';
import { redis } from '../../database/redis';

/**
 * Hot rider location state lives in Redis only:
 *   tl:riders:geo          GEO set   member=riderId               (nearest-rider queries)
 *   tl:riders:seen         ZSET      member=riderId score=ms      (last ping, Redis server clock)
 *   tl:rider:<id>:loc      HASH      lat,lng,ts,heading,speed     (latest fix, TTL 1h)
 *   tl:rider:<id>:orders   SET       active order ids             (tracking fan-out)
 * One ping = one Lua call (one round trip, atomic). PostgreSQL is only
 * written when a rider transitions offline -> online.
 */
export const KEYS = {
  geo: 'tl:riders:geo',
  seen: 'tl:riders:seen',
  loc: (riderId: string) => `tl:rider:${riderId}:loc`,
  orders: (riderId: string) => `tl:rider:${riderId}:orders`,
};

const PING_SCRIPT = `
local t = redis.call('TIME')
local now = tonumber(t[1]) * 1000 + math.floor(tonumber(t[2]) / 1000)
local prev = redis.call('ZSCORE', KEYS[2], ARGV[1])
redis.call('GEOADD', KEYS[1], ARGV[2], ARGV[3], ARGV[1])
redis.call('ZADD', KEYS[2], now, ARGV[1])
redis.call('HSET', KEYS[3], 'lat', ARGV[3], 'lng', ARGV[2], 'ts', now, 'heading', ARGV[4], 'speed', ARGV[5])
redis.call('PEXPIRE', KEYS[3], 3600000)
if prev then return {now, prev} end
return {now, -1}
`;

const SWEEP_SCRIPT = `
local t = redis.call('TIME')
local now = tonumber(t[1]) * 1000 + math.floor(tonumber(t[2]) / 1000)
local cutoff = now - tonumber(ARGV[1])
local stale = redis.call('ZRANGEBYSCORE', KEYS[1], '-inf', '(' .. cutoff, 'LIMIT', 0, tonumber(ARGV[2]))
for _, id in ipairs(stale) do
  redis.call('ZREM', KEYS[1], id)
  redis.call('ZREM', KEYS[2], id)
end
return stale
`;

const NOW_SCRIPT = `
local t = redis.call('TIME')
return tonumber(t[1]) * 1000 + math.floor(tonumber(t[2]) / 1000)
`;

interface ScriptedRedis extends Redis {
  tlPing(
    geo: string,
    seen: string,
    loc: string,
    id: string,
    lng: string,
    lat: string,
    heading: string,
    speed: string,
  ): Promise<[number, number]>;
  tlSweep(seen: string, geo: string, maxAgeMs: string, limit: string): Promise<string[]>;
  tlNow(): Promise<number>;
}

function scripted(client: Redis): ScriptedRedis {
  const c = client as ScriptedRedis;
  if (!('tlPing' in c)) {
    client.defineCommand('tlPing', { numberOfKeys: 3, lua: PING_SCRIPT });
    client.defineCommand('tlSweep', { numberOfKeys: 2, lua: SWEEP_SCRIPT });
    client.defineCommand('tlNow', { numberOfKeys: 0, lua: NOW_SCRIPT });
  }
  return c;
}

export interface PingResult {
  ts: number;
  /** True when the rider had no ping within the offline window (offline -> online). */
  cameOnline: boolean;
}

export interface NearbyRider {
  riderId: string;
  distanceKm: number;
  lastSeenMs: number;
}

export interface RiderFix {
  lat: number;
  lng: number;
  ts: number;
  heading?: number;
  speed?: number;
}

const offlineMs = () => env.RIDER_OFFLINE_AFTER_SECONDS * 1000;

export const locationStore = {
  async recordPing(
    riderId: string,
    lat: number,
    lng: number,
    extra: { heading?: number; speed?: number } = {},
  ): Promise<PingResult> {
    const [ts, prev] = await scripted(redis).tlPing(
      KEYS.geo,
      KEYS.seen,
      KEYS.loc(riderId),
      riderId,
      String(lng),
      String(lat),
      extra.heading === undefined ? '' : String(extra.heading),
      extra.speed === undefined ? '' : String(extra.speed),
    );
    const prevMs = Number(prev);
    return { ts: Number(ts), cameOnline: prevMs < 0 || Number(ts) - prevMs > offlineMs() };
  },

  /** Redis server time in ms — the single clock used for last-seen decisions. */
  async nowMs(): Promise<number> {
    return Number(await scripted(redis).tlNow());
  },

  /**
   * Nearest riders by straight-line distance (GEOSEARCH ... ASC), filtered to
   * those seen within the offline window. Callers MUST still verify capacity
   * and status in PostgreSQL — Redis is a fast index, not the authority.
   */
  async findNearby(lat: number, lng: number, radiusKm: number, count: number): Promise<NearbyRider[]> {
    const raw = (await redis.call(
      'GEOSEARCH',
      KEYS.geo,
      'FROMLONLAT',
      String(lng),
      String(lat),
      'BYRADIUS',
      String(radiusKm),
      'km',
      'ASC',
      'COUNT',
      String(count),
      'WITHDIST',
    )) as [string, string][];
    if (raw.length === 0) return [];
    const ids = raw.map(([id]) => id);
    const [scores, now] = await Promise.all([
      redis.call('ZMSCORE', KEYS.seen, ...ids) as Promise<(string | null)[]>,
      this.nowMs(),
    ]);
    const cutoff = now - offlineMs();
    const out: NearbyRider[] = [];
    raw.forEach(([id, dist], i) => {
      const seen = scores[i];
      if (seen !== null && seen !== undefined && Number(seen) >= cutoff) {
        out.push({ riderId: id, distanceKm: Number(dist), lastSeenMs: Number(seen) });
      }
    });
    return out;
  },

  async getFix(riderId: string): Promise<RiderFix | null> {
    const h = await redis.hgetall(KEYS.loc(riderId));
    if (!h.lat || !h.lng || !h.ts) return null;
    const fix: RiderFix = { lat: Number(h.lat), lng: Number(h.lng), ts: Number(h.ts) };
    if (h.heading) fix.heading = Number(h.heading);
    if (h.speed) fix.speed = Number(h.speed);
    return fix;
  },

  async isOnline(riderId: string): Promise<boolean> {
    const [score, now] = await Promise.all([redis.zscore(KEYS.seen, riderId), this.nowMs()]);
    return score !== null && Number(score) >= now - offlineMs();
  },

  /** Removes riders silent for longer than the offline window from the GEO index. */
  async sweepOffline(limit = 1000): Promise<string[]> {
    return scripted(redis).tlSweep(KEYS.seen, KEYS.geo, String(offlineMs()), String(limit));
  },

  async onlineCount(): Promise<number> {
    const now = await this.nowMs();
    return redis.zcount(KEYS.seen, now - offlineMs(), '+inf');
  },

  async addActiveOrder(riderId: string, orderId: string): Promise<void> {
    await redis.sadd(KEYS.orders(riderId), orderId);
  },
  async removeActiveOrder(riderId: string, orderId: string): Promise<void> {
    await redis.srem(KEYS.orders(riderId), orderId);
  },
  async activeOrders(riderId: string): Promise<string[]> {
    return redis.smembers(KEYS.orders(riderId));
  },
};

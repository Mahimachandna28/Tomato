import request from 'supertest';
import type { Express } from 'express';
import { redis } from '../../src/database/redis';
import { KEYS } from '../../src/modules/riders/location.store';

export function ping(app: Express, riderId: string, token: string, lat: number, lng: number) {
  return request(app)
    .post(`/api/riders/${riderId}/location`)
    .set('Authorization', `Bearer ${token}`)
    .send({ lat, lng });
}

/** Deterministically ages a rider's last ping (no sleeping): sets last-seen to now - ageMs. */
export async function ageRiderPing(riderId: string, ageMs: number) {
  const [sec, micro] = (await redis.time()) as unknown as [string | number, string | number];
  const now = Number(sec) * 1000 + Math.floor(Number(micro) / 1000);
  await redis.zadd(KEYS.seen, now - ageMs, riderId);
}

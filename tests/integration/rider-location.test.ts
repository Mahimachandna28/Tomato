import request from 'supertest';
import { beforeEach, describe, expect, it } from 'vitest';
import { createApp } from '../../src/app';
import { prisma } from '../../src/database/prisma';
import { redis } from '../../src/database/redis';
import { KEYS, locationStore } from '../../src/modules/riders/location.store';
import { ridersService } from '../../src/modules/riders/riders.service';
import { resetState } from '../helpers/db';
import { DELHI, createAdmin, createRider } from '../helpers/factories';
import { ageRiderPing, ping } from '../helpers/location';

const app = createApp();

describe('rider location ingestion', () => {
  beforeEach(resetState);

  it('stores the ping in Redis GEO and marks the rider online', async () => {
    const r = await createRider();
    const res = await ping(app, r.id, r.token, DELHI.lat, DELHI.lng);
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ rider_id: r.id, online: true, lat: DELHI.lat, lng: DELHI.lng });

    const pos = await redis.geopos(KEYS.geo, r.id);
    expect(Number(pos[0]![0])).toBeCloseTo(DELHI.lng, 4);
    expect(Number(pos[0]![1])).toBeCloseTo(DELHI.lat, 4);
    expect(await locationStore.isOnline(r.id)).toBe(true);
    expect((await prisma.rider.findUniqueOrThrow({ where: { id: r.id } })).status).toBe('ONLINE');
  });

  it('does not write PostgreSQL on every ping', async () => {
    const r = await createRider();
    await ping(app, r.id, r.token, DELHI.lat, DELHI.lng);
    const first = await prisma.rider.findUniqueOrThrow({ where: { id: r.id } });
    for (let i = 1; i <= 5; i++) await ping(app, r.id, r.token, DELHI.lat + i * 0.001, DELHI.lng);
    const after = await prisma.rider.findUniqueOrThrow({ where: { id: r.id } });
    expect(after.updatedAt.getTime()).toBe(first.updatedAt.getTime());
    const fix = await locationStore.getFix(r.id);
    expect(fix?.lat).toBeCloseTo(DELHI.lat + 0.005, 6);
  });

  it('rejects invalid coordinates', async () => {
    const r = await createRider();
    for (const body of [{ lat: 91, lng: 0 }, { lat: 0, lng: 181 }, { lat: 'abc', lng: 1 }, { lat: '', lng: 1 }, {}]) {
      const res = await request(app)
        .post(`/api/riders/${r.id}/location`)
        .set('Authorization', `Bearer ${r.token}`)
        .send(body);
      expect(res.status, JSON.stringify(body)).toBe(400);
      expect(res.body.error.code).toBe('VALIDATION_ERROR');
    }
  });

  it('prevents spoofing another rider and non-rider pings', async () => {
    const a = await createRider();
    const b = await createRider();
    const spoof = await ping(app, b.id, a.token, DELHI.lat, DELHI.lng);
    expect(spoof.status).toBe(403);
    expect(spoof.body.error.code).toBe('FORBIDDEN_OWNERSHIP');
    expect(await redis.zscore(KEYS.seen, b.id)).toBeNull();

    const admin = await createAdmin();
    expect((await ping(app, a.id, admin.token, DELHI.lat, DELHI.lng)).status).toBe(403);
    expect((await request(app).post(`/api/riders/${a.id}/location`).send({ lat: 1, lng: 1 })).status).toBe(401);
  });

  it('finds the nearest online riders with GEOSEARCH', async () => {
    const near = await createRider();
    const far = await createRider();
    const outside = await createRider();
    await ping(app, near.id, near.token, DELHI.lat + 0.001, DELHI.lng);
    await ping(app, far.id, far.token, DELHI.lat + 0.02, DELHI.lng);
    await ping(app, outside.id, outside.token, DELHI.lat + 0.5, DELHI.lng);
    const found = await locationStore.findNearby(DELHI.lat, DELHI.lng, 5, 10);
    expect(found.map((f) => f.riderId)).toEqual([near.id, far.id]);
    expect(found[0]!.distanceKm).toBeLessThan(found[1]!.distanceKm);
  });

  it('riders without a ping for 60 seconds are offline and excluded', async () => {
    const r = await createRider();
    await ping(app, r.id, r.token, DELHI.lat, DELHI.lng);
    await ageRiderPing(r.id, 59_000);
    expect(await locationStore.isOnline(r.id)).toBe(true);

    await ageRiderPing(r.id, 60_001);
    expect(await locationStore.isOnline(r.id)).toBe(false);
    expect(await locationStore.findNearby(DELHI.lat, DELHI.lng, 5, 10)).toEqual([]);

    const swept = await ridersService.markStaleRidersOffline();
    expect(swept).toEqual([r.id]);
    expect(await redis.geopos(KEYS.geo, r.id)).toEqual([null]);
    expect((await prisma.rider.findUniqueOrThrow({ where: { id: r.id } })).status).toBe('OFFLINE');

    // The next ping brings the rider back online.
    await ping(app, r.id, r.token, DELHI.lat, DELHI.lng);
    expect((await prisma.rider.findUniqueOrThrow({ where: { id: r.id } })).status).toBe('ONLINE');
  });

  it('exposes rider profile to self and admin only', async () => {
    const r = await createRider(3);
    const other = await createRider();
    const admin = await createAdmin();
    await ping(app, r.id, r.token, DELHI.lat, DELHI.lng);
    const self = await request(app).get(`/api/riders/${r.id}`).set('Authorization', `Bearer ${r.token}`);
    expect(self.body).toMatchObject({ id: r.id, capacity: 3, active_count: 0, status: 'ONLINE' });
    expect((await request(app).get(`/api/riders/${r.id}`).set('Authorization', `Bearer ${other.token}`)).status).toBe(
      403,
    );
    expect((await request(app).get(`/api/riders/${r.id}`).set('Authorization', `Bearer ${admin.token}`)).status).toBe(
      200,
    );
  });
});

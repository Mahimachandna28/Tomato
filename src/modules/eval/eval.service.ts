import { randomBytes, randomUUID } from 'node:crypto';
import { env } from '../../config/env';
import { logger } from '../../config/logger';
import { randomPointNear } from '../../common/utils/geo';
import { prisma } from '../../database/prisma';
import { hashPassword } from '../auth/password';
import { signAccessToken } from '../auth/token.service';
import { locationStore } from '../riders/location.store';
import type { CreateActorsInput } from './eval.schemas';

/** Spread of generated actors around `near` (km). */
const SPREAD_KM = { riders: 1.5, restaurants: 1, customers: 3 } as const;
const PING_CHUNK = 100;

export interface EvalActors {
  riders: { id: string; token: string; capacity: number }[];
  restaurants: { id: string; token: string }[];
  customers: { id: string; token: string }[];
}

/**
 * Creates real users + role rows in PostgreSQL (one transaction), mints JWTs
 * the normal auth middleware accepts, and puts riders online in Redis GEO
 * near the requested point so dispatch can find them immediately.
 */
export async function createEvalActors(input: CreateActorsInput): Promise<EvalActors> {
  const batch = randomUUID().slice(0, 8);
  // One unguessable password per batch, hashed once (actors are token-driven).
  const passwordHash = await hashPassword(randomBytes(18).toString('base64url'));
  const now = new Date();

  type Row = { userId: string; actorId: string; n: number; lat: number; lng: number };
  const make = (n: number, spread: number): Row[] =>
    Array.from({ length: n }, (_, i) => ({
      userId: randomUUID(),
      actorId: randomUUID(),
      n: i + 1,
      ...randomPointNear(input.near, spread),
    }));
  const riders = make(input.riders, SPREAD_KM.riders);
  const restaurants = make(input.restaurants, SPREAD_KM.restaurants);
  const customers = make(input.customers, SPREAD_KM.customers);
  const email = (role: string, n: number) => `eval-${batch}-${role}-${n}@eval.tomato.local`;

  await prisma.$transaction(async (tx) => {
    await tx.user.createMany({
      data: [
        ...riders.map((r) => ({
          id: r.userId,
          email: email('rider', r.n),
          passwordHash,
          role: 'rider' as const,
          name: `Eval Rider ${r.n}`,
        })),
        ...restaurants.map((r) => ({
          id: r.userId,
          email: email('restaurant', r.n),
          passwordHash,
          role: 'restaurant' as const,
          name: `Eval Restaurant ${r.n}`,
        })),
        ...customers.map((c) => ({
          id: c.userId,
          email: email('customer', c.n),
          passwordHash,
          role: 'customer' as const,
          name: `Eval Customer ${c.n}`,
        })),
      ],
    });
    if (riders.length) {
      await tx.rider.createMany({
        data: riders.map((r) => ({
          id: r.actorId,
          userId: r.userId,
          name: `Eval Rider ${r.n}`,
          capacity: input.rider_capacity,
          status: 'ONLINE' as const,
          lastSeenAt: now,
          lastLat: r.lat,
          lastLng: r.lng,
        })),
      });
    }
    if (restaurants.length) {
      await tx.restaurant.createMany({
        data: restaurants.map((r) => ({
          id: r.actorId,
          userId: r.userId,
          name: `Eval Restaurant ${r.n}`,
          lat: r.lat,
          lng: r.lng,
          prepMinutes: env.DEFAULT_PREP_MINUTES,
        })),
      });
    }
    if (customers.length) {
      await tx.customer.createMany({
        data: customers.map((c) => ({ id: c.actorId, userId: c.userId, defaultLat: c.lat, defaultLng: c.lng })),
      });
    }
  });

  // Riders become discoverable only after their rows are committed.
  for (let i = 0; i < riders.length; i += PING_CHUNK) {
    await Promise.all(riders.slice(i, i + PING_CHUNK).map((r) => locationStore.recordPing(r.actorId, r.lat, r.lng)));
  }

  const ttl = env.EVAL_TOKEN_TTL;
  logger.info(
    { batch, riders: riders.length, restaurants: restaurants.length, customers: customers.length },
    'eval actors created',
  );
  return {
    riders: riders.map((r) => ({
      id: r.actorId,
      token: signAccessToken({ userId: r.userId, role: 'rider', actorId: r.actorId }, ttl).token,
      capacity: input.rider_capacity,
    })),
    restaurants: restaurants.map((r) => ({
      id: r.actorId,
      token: signAccessToken({ userId: r.userId, role: 'restaurant', actorId: r.actorId }, ttl).token,
    })),
    customers: customers.map((c) => ({
      id: c.actorId,
      token: signAccessToken({ userId: c.userId, role: 'customer', actorId: c.actorId }, ttl).token,
    })),
  };
}

import request from 'supertest';
import type { Express } from 'express';
import { prisma } from '../../src/database/prisma';
import { dispatchRepository } from '../../src/modules/dispatch/dispatch.repository';

/** Test setup only: inserts a PENDING offer directly (bypassing dispatch selection) to stage races. */
export async function forceOffer(orderId: string, riderId: string, ttlSeconds = 30) {
  return prisma.$transaction((tx) =>
    dispatchRepository.insertOffer(tx, { orderId, riderId, ttlSeconds, distanceKm: 1, score: 1, attempt: 1 }),
  );
}

/** Moves an offer's deadline relative to the database clock (deterministic expiry control). */
export async function setOfferDeadline(offerId: string, offsetMs: number) {
  await prisma.$executeRaw`
    UPDATE delivery_offers SET expires_at = clock_timestamp() + make_interval(secs => ${offsetMs / 1000})
     WHERE id = ${offerId}::uuid`;
}

export function acceptOffer(app: Express, riderId: string, token: string, offerId: string) {
  return request(app)
    .post(`/api/riders/${riderId}/offers/${offerId}/accept`)
    .set('Authorization', `Bearer ${token}`)
    .send();
}

export function rejectOffer(app: Express, riderId: string, token: string, offerId: string) {
  return request(app)
    .post(`/api/riders/${riderId}/offers/${offerId}/reject`)
    .set('Authorization', `Bearer ${token}`)
    .send({});
}

export function listOffers(app: Express, riderId: string, token: string) {
  return request(app).get(`/api/riders/${riderId}/offers`).set('Authorization', `Bearer ${token}`);
}

import { z } from 'zod';
import { latitude, longitude } from '../../common/validators/common';

/** Accepts {lat,lng} or {latitude,longitude}; heading/speed are optional telemetry. */
export const LocationPingSchema = z.preprocess(
  (body) => {
    if (!body || typeof body !== 'object') return body;
    const b = body as Record<string, unknown>;
    return {
      lat: b.lat ?? b.latitude,
      lng: b.lng ?? b.lon ?? b.longitude,
      heading: b.heading,
      speed: b.speed ?? b.speed_kmph,
      accuracy: b.accuracy,
    };
  },
  z.object({
    lat: latitude,
    lng: longitude,
    heading: z.number().min(0).max(360).optional(),
    speed: z.number().min(0).max(200).optional(),
    accuracy: z.number().min(0).max(10_000).optional(),
  }),
);
export type LocationPing = z.infer<typeof LocationPingSchema>;

export const NearbyQuery = z.object({
  lat: latitude,
  lng: longitude,
  radius_km: z.coerce.number().min(0.1).max(50).default(5),
  limit: z.coerce.number().int().min(1).max(200).default(20),
});

/** Optional body of POST /api/riders/:id/offers/:offerId/reject. */
export const RejectOfferSchema = z.object({ reason: z.string().trim().max(200).optional() }).default({});

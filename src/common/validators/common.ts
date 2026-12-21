import { z } from 'zod';

export const latitude = z.coerce
  .number({ invalid_type_error: 'latitude must be a number' })
  .finite()
  .min(-90, 'latitude must be between -90 and 90')
  .max(90, 'latitude must be between -90 and 90');

export const longitude = z.coerce
  .number({ invalid_type_error: 'longitude must be a number' })
  .finite()
  .min(-180, 'longitude must be between -180 and 180')
  .max(180, 'longitude must be between -180 and 180');

export const uuidParam = (name: string) => z.string().uuid(`${name} must be a valid id`);

export const LatLng = z.object({ lat: latitude, lng: longitude });
export type LatLngInput = z.infer<typeof LatLng>;

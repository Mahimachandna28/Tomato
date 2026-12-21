import { z } from 'zod';

/** Accepts numbers or non-empty numeric strings ("" must not coerce to 0). */
function coordinate(label: string, min: number, max: number) {
  return z.preprocess(
    (v) => (typeof v === 'string' && v.trim() !== '' ? Number(v) : v),
    z
      .number({ invalid_type_error: `${label} must be a number`, required_error: `${label} is required` })
      .finite(`${label} must be a finite number`)
      .min(min, `${label} must be between ${min} and ${max}`)
      .max(max, `${label} must be between ${min} and ${max}`),
  ) as unknown as z.ZodNumber;
}

export const latitude = coordinate('latitude', -90, 90);
export const longitude = coordinate('longitude', -180, 180);

export const uuidParam = (name: string) => z.string().uuid(`${name} must be a valid id`);

export const LatLng = z.object({ lat: latitude, lng: longitude });
export type LatLngInput = z.infer<typeof LatLng>;

import { z } from 'zod';
import { LatLng } from '../../common/validators/common';

const count = (label: string, max: number) =>
  z.coerce
    .number({ invalid_type_error: `${label} must be a number` })
    .int(`${label} must be an integer`)
    .min(0, `${label} must be >= 0`)
    .max(max, `${label} must be <= ${max}`)
    .default(0);

export const EVAL_LIMITS = { riders: 1000, restaurants: 500, customers: 1000 } as const;

export const CreateActorsSchema = z
  .object({
    riders: count('riders', EVAL_LIMITS.riders),
    restaurants: count('restaurants', EVAL_LIMITS.restaurants),
    customers: count('customers', EVAL_LIMITS.customers),
    near: LatLng,
    rider_capacity: z.coerce
      .number({ invalid_type_error: 'rider_capacity must be a number' })
      .int('rider_capacity must be an integer')
      .min(1, 'rider_capacity must be >= 1')
      .max(10, 'rider_capacity must be <= 10')
      .default(2),
  })
  .strict()
  .refine((v) => v.riders + v.restaurants + v.customers > 0, {
    message: 'at least one of riders, restaurants or customers must be > 0',
    path: ['riders'],
  });

export type CreateActorsInput = z.infer<typeof CreateActorsSchema>;

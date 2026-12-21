import { z } from 'zod';
import { latitude, longitude } from '../../common/validators/common';

const email = z.string().trim().toLowerCase().email('email must be a valid email address').max(254);
const password = z.string().min(8, 'password must be at least 8 characters').max(128);

export const RegisterSchema = z.discriminatedUnion('role', [
  z.object({
    role: z.literal('customer'),
    email,
    password,
    name: z.string().trim().min(1).max(100),
    phone: z.string().trim().max(32).optional(),
    lat: latitude.optional(),
    lng: longitude.optional(),
  }),
  z.object({
    role: z.literal('restaurant'),
    email,
    password,
    name: z.string().trim().min(1).max(100),
    address: z.string().trim().max(300).optional(),
    lat: latitude,
    lng: longitude,
    prep_minutes: z.number().int().min(1).max(120).optional(),
  }),
  z.object({
    role: z.literal('rider'),
    email,
    password,
    name: z.string().trim().min(1).max(100),
    capacity: z.number().int().min(1).max(5).default(2),
  }),
]);
export type RegisterInput = z.infer<typeof RegisterSchema>;

export const LoginSchema = z.object({ email, password: z.string().min(1).max(128) });
export type LoginInput = z.infer<typeof LoginSchema>;

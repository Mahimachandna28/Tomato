// Roles and the exact POST /api/auth/register payloads.
//
// The backend validates registration with a discriminated union on `role`
// (src/modules/auth/auth.schemas.ts): only 'customer', 'restaurant' and 'rider'
// may self-register, and 'admin' never can. Every signup request must carry one
// of these exact lowercase values; tests/unit/signup-roles.test.ts checks that
// this list matches the backend schema.

export const SIGNUP_ROLES = ['customer', 'restaurant', 'rider'] as const;
export type SignupRole = (typeof SIGNUP_ROLES)[number];
export type Role = SignupRole | 'admin';

/** Normal signup on the storefront creates a customer. */
export const DEFAULT_SIGNUP_ROLE = 'customer' satisfies SignupRole;

interface Credentials {
  name: string;
  email: string;
  password: string;
}

export type RegisterPayload =
  | (Credentials & { role: 'customer'; phone?: string; lat?: number; lng?: number })
  | (Credentials & { role: 'restaurant'; lat: number; lng: number; address?: string; prep_minutes?: number })
  | (Credentials & { role: 'rider'; capacity?: number });

const creds = (c: Credentials): Credentials => ({ name: c.name.trim(), email: c.email.trim(), password: c.password });

export function customerSignup(
  c: Credentials & { phone?: string; lat?: number; lng?: number },
): Extract<RegisterPayload, { role: 'customer' }> {
  return {
    role: DEFAULT_SIGNUP_ROLE,
    ...creds(c),
    ...(c.phone ? { phone: c.phone } : {}),
    ...(typeof c.lat === 'number' && typeof c.lng === 'number' ? { lat: c.lat, lng: c.lng } : {}),
  };
}

export function restaurantSignup(
  c: Credentials & { lat: number; lng: number; address?: string; prep_minutes?: number },
): Extract<RegisterPayload, { role: 'restaurant' }> {
  return {
    role: 'restaurant',
    ...creds(c),
    lat: c.lat,
    lng: c.lng,
    ...(c.address ? { address: c.address } : {}),
    ...(c.prep_minutes ? { prep_minutes: c.prep_minutes } : {}),
  };
}

export function riderSignup(c: Credentials & { capacity?: number }): Extract<RegisterPayload, { role: 'rider' }> {
  return { role: 'rider', ...creds(c), ...(c.capacity ? { capacity: c.capacity } : {}) };
}

import { describe, expect, it } from 'vitest';
import { RegisterSchema } from '../../src/modules/auth/auth.schemas';
import {
  customerSignup,
  DEFAULT_SIGNUP_ROLE,
  restaurantSignup,
  riderSignup,
  SIGNUP_ROLES,
} from '../../web/src/lib/roles';

const creds = { name: ' Asha ', email: ' asha@example.com ', password: 'Sup3rSecret!' };

describe('signup roles: frontend and backend agree', () => {
  it('the web app offers exactly the roles the backend accepts for public signup, never admin', () => {
    const backend = RegisterSchema.options.map((o) => o.shape.role.value).sort();
    expect([...SIGNUP_ROLES].sort()).toEqual(backend);
    expect(backend).not.toContain('admin');
    expect(DEFAULT_SIGNUP_ROLE).toBe('customer');
  });

  it('storefront signup sends role "customer" and passes backend validation', () => {
    const body = customerSignup({ ...creds, phone: '9876543210', lat: 28.61, lng: 77.21 });
    expect(body).toEqual({
      role: 'customer',
      name: 'Asha',
      email: 'asha@example.com',
      password: 'Sup3rSecret!',
      phone: '9876543210',
      lat: 28.61,
      lng: 77.21,
    });
    const parsed = RegisterSchema.safeParse(body);
    expect(parsed.success).toBe(true);
    expect(parsed.success && parsed.data.role).toBe('customer');
    // empty optional fields are left out rather than sent as empty strings
    expect(customerSignup({ ...creds, phone: '' })).not.toHaveProperty('phone');
  });

  it('restaurant and rider payloads carry their exact role and pass validation', () => {
    const restaurant = restaurantSignup({ ...creds, lat: 28.6, lng: 77.2, address: 'CP, New Delhi' });
    const rider = riderSignup({ ...creds, capacity: 2 });
    expect(restaurant.role).toBe('restaurant');
    expect(rider.role).toBe('rider');
    expect(RegisterSchema.safeParse(restaurant).success).toBe(true);
    expect(RegisterSchema.safeParse(rider).success).toBe(true);
  });

  it('rejects admin, unknown, wrongly cased and missing roles', () => {
    for (const role of ['admin', 'user', 'Customer', 'CUSTOMER', ' customer', '', null]) {
      const r = RegisterSchema.safeParse({ ...creds, role });
      expect(r.success, String(role)).toBe(false);
    }
  });

  it('the old storefront payload (no role) is what produced the signup error', () => {
    const r = RegisterSchema.safeParse({ ...creds, lat: 28.6, lng: 77.2 });
    expect(r.success).toBe(false);
    expect(!r.success && r.error.issues[0]!.message).toBe(
      "Invalid discriminator value. Expected 'customer' | 'restaurant' | 'rider'",
    );
  });
});

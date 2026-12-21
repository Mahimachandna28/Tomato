import { prisma } from '../../src/database/prisma';
import { signAccessToken } from '../../src/modules/auth/token.service';

let seq = 0;
const uniq = () => `${Date.now().toString(36)}${(seq++).toString(36)}${Math.random().toString(36).slice(2, 6)}`;

export const DELHI = { lat: 28.6139, lng: 77.209 };

export async function createCustomer(loc = { lat: DELHI.lat + 0.01, lng: DELHI.lng + 0.01 }) {
  const user = await prisma.user.create({
    data: { email: `cust-${uniq()}@test.io`, passwordHash: 'x', role: 'customer', name: 'Test Customer' },
  });
  const customer = await prisma.customer.create({
    data: { userId: user.id, defaultLat: loc.lat, defaultLng: loc.lng },
  });
  const { token } = signAccessToken({ userId: user.id, role: 'customer', actorId: customer.id });
  return { user, customer, id: customer.id, token };
}

export async function createRestaurant(loc = DELHI) {
  const user = await prisma.user.create({
    data: { email: `rest-${uniq()}@test.io`, passwordHash: 'x', role: 'restaurant', name: 'Test Restaurant' },
  });
  const restaurant = await prisma.restaurant.create({
    data: { userId: user.id, name: 'Test Restaurant', lat: loc.lat, lng: loc.lng },
  });
  const { token } = signAccessToken({ userId: user.id, role: 'restaurant', actorId: restaurant.id });
  return { user, restaurant, id: restaurant.id, token };
}

export async function createRider(capacity = 2) {
  const user = await prisma.user.create({
    data: { email: `rider-${uniq()}@test.io`, passwordHash: 'x', role: 'rider', name: 'Test Rider' },
  });
  const rider = await prisma.rider.create({ data: { userId: user.id, name: 'Test Rider', capacity } });
  const { token } = signAccessToken({ userId: user.id, role: 'rider', actorId: rider.id });
  return { user, rider, id: rider.id, token };
}

export async function createAdmin() {
  const user = await prisma.user.create({
    data: { email: `admin-${uniq()}@test.io`, passwordHash: 'x', role: 'admin', name: 'Admin' },
  });
  const { token } = signAccessToken({ userId: user.id, role: 'admin' });
  return { user, id: user.id, token };
}

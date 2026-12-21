/**
 * Development seed data. Idempotent: re-running upserts the same actors.
 * Passwords below are for local development only.
 */
import 'dotenv/config';
import bcrypt from 'bcryptjs';
import { PrismaClient } from '@prisma/client';

const prisma = new PrismaClient();
const CENTER = { lat: 28.6139, lng: 77.209 }; // New Delhi

async function upsertUser(
  email: string,
  name: string,
  role: 'customer' | 'restaurant' | 'rider' | 'admin',
  hash: string,
) {
  return prisma.user.upsert({
    where: { email },
    update: {},
    create: { email, name, role, passwordHash: hash },
  });
}

async function main(): Promise<void> {
  const hash = await bcrypt.hash('Password123!', 10);

  await upsertUser('admin@tomato.local', 'Ops Admin', 'admin', hash);

  const restaurants = [
    { name: 'Spice Route', dLat: 0.004, dLng: 0.003 },
    { name: 'Tandoor Express', dLat: -0.006, dLng: 0.002 },
    { name: 'Biryani House', dLat: 0.002, dLng: -0.007 },
  ];
  for (const [i, r] of restaurants.entries()) {
    const user = await upsertUser(`restaurant${i + 1}@tomato.local`, r.name, 'restaurant', hash);
    await prisma.restaurant.upsert({
      where: { userId: user.id },
      update: {},
      create: {
        userId: user.id,
        name: r.name,
        address: `${r.name}, Connaught Place`,
        lat: CENTER.lat + r.dLat,
        lng: CENTER.lng + r.dLng,
      },
    });
  }

  for (let i = 1; i <= 5; i++) {
    const user = await upsertUser(`rider${i}@tomato.local`, `Rider ${i}`, 'rider', hash);
    await prisma.rider.upsert({
      where: { userId: user.id },
      update: {},
      create: { userId: user.id, name: `Rider ${i}`, capacity: 2 },
    });
  }

  for (let i = 1; i <= 3; i++) {
    const user = await upsertUser(`customer${i}@tomato.local`, `Customer ${i}`, 'customer', hash);
    await prisma.customer.upsert({
      where: { userId: user.id },
      update: {},
      create: { userId: user.id, defaultLat: CENTER.lat + 0.01 * i, defaultLng: CENTER.lng - 0.008 * i },
    });
  }

  console.log('Seed complete. Login with <role><n>@tomato.local / Password123! (admin@tomato.local for admin).');
}

main()
  .catch((err) => {
    console.error(err);
    process.exit(1);
  })
  .finally(() => prisma.$disconnect());

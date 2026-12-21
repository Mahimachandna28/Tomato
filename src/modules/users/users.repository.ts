import type { Prisma, Role } from '@prisma/client';
import { prisma, type Tx } from '../../database/prisma';

export type UserWithProfiles = Prisma.UserGetPayload<{
  include: { customer: true; restaurant: true; rider: true };
}>;

export const usersRepository = {
  findByEmail(email: string): Promise<UserWithProfiles | null> {
    return prisma.user.findUnique({
      where: { email },
      include: { customer: true, restaurant: true, rider: true },
    });
  },

  findById(id: string): Promise<UserWithProfiles | null> {
    return prisma.user.findUnique({
      where: { id },
      include: { customer: true, restaurant: true, rider: true },
    });
  },

  create(tx: Tx, data: { email: string; name: string; role: Role; passwordHash: string }) {
    return tx.user.create({ data });
  },
};

export function actorIdOf(user: UserWithProfiles): string | undefined {
  switch (user.role) {
    case 'customer':
      return user.customer?.id;
    case 'restaurant':
      return user.restaurant?.id;
    case 'rider':
      return user.rider?.id;
    default:
      return undefined;
  }
}

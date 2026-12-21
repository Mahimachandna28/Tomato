import { AppError } from '../../common/errors/app-error';
import type { AuthContext } from '../../common/types/auth';
import { isUniqueViolation, withTransaction } from '../../database/prisma';
import { actorIdOf, usersRepository, type UserWithProfiles } from '../users/users.repository';
import type { LoginInput, RegisterInput } from './auth.schemas';
import { burnPasswordCheck, hashPassword, verifyPassword } from './password';
import { signAccessToken } from './token.service';

export function presentUser(user: UserWithProfiles) {
  return {
    id: user.id,
    email: user.email,
    name: user.name,
    role: user.role,
    actor_id: actorIdOf(user) ?? null,
  };
}

function issue(user: UserWithProfiles) {
  const ctx: AuthContext = { userId: user.id, role: user.role, actorId: actorIdOf(user) };
  const { token, expiresIn } = signAccessToken(ctx);
  return { token, token_type: 'Bearer', expires_in: expiresIn, user: presentUser(user) };
}

export const authService = {
  async register(input: RegisterInput) {
    const passwordHash = await hashPassword(input.password);
    try {
      const userId = await withTransaction(async (tx) => {
        const user = await usersRepository.create(tx, {
          email: input.email,
          name: input.name,
          role: input.role,
          passwordHash,
        });
        if (input.role === 'customer') {
          await tx.customer.create({
            data: { userId: user.id, phone: input.phone, defaultLat: input.lat, defaultLng: input.lng },
          });
        } else if (input.role === 'restaurant') {
          await tx.restaurant.create({
            data: {
              userId: user.id,
              name: input.name,
              address: input.address,
              lat: input.lat,
              lng: input.lng,
              prepMinutes: input.prep_minutes ?? 15,
            },
          });
        } else {
          await tx.rider.create({ data: { userId: user.id, name: input.name, capacity: input.capacity } });
        }
        return user.id;
      });
      const user = await usersRepository.findById(userId);
      if (!user) throw AppError.notFound('User not found');
      return issue(user);
    } catch (err) {
      if (isUniqueViolation(err, 'email')) throw AppError.conflict('Email is already registered', 'EMAIL_TAKEN');
      throw err;
    }
  },

  async login(input: LoginInput) {
    const user = await usersRepository.findByEmail(input.email);
    if (!user) {
      await burnPasswordCheck(input.password);
      throw AppError.unauthorized('Invalid email or password', 'INVALID_CREDENTIALS');
    }
    const ok = await verifyPassword(input.password, user.passwordHash);
    if (!ok) throw AppError.unauthorized('Invalid email or password', 'INVALID_CREDENTIALS');
    return issue(user);
  },

  async me(ctx: AuthContext) {
    const user = await usersRepository.findById(ctx.userId);
    if (!user) throw AppError.unauthorized('User no longer exists', 'INVALID_TOKEN');
    return presentUser(user);
  },
};

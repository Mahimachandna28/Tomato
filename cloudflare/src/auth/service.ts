import type { AuthContext, RoleName } from '../../../src/common/types/auth';
import type { LoginInput, RegisterInput } from '../../../src/modules/auth/auth.schemas';
import type { Config } from '../env';
import { AppError } from '../http/errors';
import { dbNow, isUniqueViolation, uuid } from '../lib/db';
import { signAccessToken } from './jwt';
import { burnPasswordCheck, hashPassword, verifyPassword } from './password';

export interface UserRow {
  id: string;
  email: string;
  name: string;
  role: RoleName;
  password_hash: string;
  actor_id: string | null;
}

export const USER_SQL = `
  SELECT u.id, u.email, u.name, u.role, u.password_hash,
         COALESCE(c.id, r.id, rd.id) AS actor_id
    FROM users u
    LEFT JOIN customers c ON c.user_id = u.id
    LEFT JOIN restaurants r ON r.user_id = u.id
    LEFT JOIN riders rd ON rd.user_id = u.id`;

export const presentUser = (u: UserRow) => ({
  id: u.id,
  email: u.email,
  name: u.name,
  role: u.role,
  actor_id: u.actor_id ?? null,
});

export async function issue(conf: Config, secret: string, u: UserRow) {
  const ctx: AuthContext = { userId: u.id, role: u.role, actorId: u.actor_id ?? undefined };
  const { token, expiresIn } = await signAccessToken(ctx, {
    secret,
    issuer: conf.jwtIssuer,
    expiresInSeconds: conf.jwtExpiresInSeconds,
  });
  return { token, token_type: 'Bearer', expires_in: expiresIn, user: presentUser(u) };
}

export const authService = {
  async register(db: D1Database, conf: Config, secret: string, input: RegisterInput) {
    const passwordHash = await hashPassword(input.password, conf.pbkdf2Iterations);
    const userId = uuid();
    const actorId = uuid();
    const now = await dbNow(db);
    const profile =
      input.role === 'customer'
        ? db
            .prepare(
              'INSERT INTO customers (id, user_id, phone, default_lat, default_lng, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
            )
            .bind(actorId, userId, input.phone ?? null, input.lat ?? null, input.lng ?? null, now, now)
        : input.role === 'restaurant'
          ? db
              .prepare(
                'INSERT INTO restaurants (id, user_id, name, address, lat, lng, prep_minutes, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)',
              )
              .bind(
                actorId,
                userId,
                input.name,
                input.address ?? null,
                input.lat,
                input.lng,
                input.prep_minutes ?? 15,
                now,
                now,
              )
          : db
              .prepare(
                'INSERT INTO riders (id, user_id, name, capacity, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)',
              )
              .bind(actorId, userId, input.name, input.capacity, now, now);
    try {
      await db.batch([
        db
          .prepare(
            'INSERT INTO users (id, email, password_hash, role, name, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
          )
          .bind(userId, input.email, passwordHash, input.role, input.name, now, now),
        profile,
      ]);
    } catch (err) {
      if (isUniqueViolation(err)) throw AppError.conflict('Email is already registered', 'EMAIL_TAKEN');
      throw err;
    }
    const user = await db.prepare(`${USER_SQL} WHERE u.id = ?`).bind(userId).first<UserRow>();
    if (!user) throw AppError.notFound('User not found');
    return issue(conf, secret, user);
  },

  async login(db: D1Database, conf: Config, secret: string, input: LoginInput) {
    const user = await db.prepare(`${USER_SQL} WHERE u.email = ?`).bind(input.email).first<UserRow>();
    if (!user) {
      await burnPasswordCheck(input.password, conf.pbkdf2Iterations);
      throw AppError.unauthorized('Invalid email or password', 'INVALID_CREDENTIALS');
    }
    if (!(await verifyPassword(input.password, user.password_hash))) {
      throw AppError.unauthorized('Invalid email or password', 'INVALID_CREDENTIALS');
    }
    return issue(conf, secret, user);
  },

  async me(db: D1Database, ctx: AuthContext) {
    const user = await db.prepare(`${USER_SQL} WHERE u.id = ?`).bind(ctx.userId).first<UserRow>();
    if (!user) throw AppError.unauthorized('User no longer exists', 'INVALID_TOKEN');
    return presentUser(user);
  },
};

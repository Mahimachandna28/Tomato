import jwt, { type SignOptions } from 'jsonwebtoken';
import { z } from 'zod';
import { env } from '../../config/env';
import { AppError } from '../../common/errors/app-error';
import { ROLES, type AuthContext } from '../../common/types/auth';

const ClaimsSchema = z.object({
  sub: z.string().uuid(),
  role: z.enum(ROLES),
  aid: z.string().uuid().optional(),
});

export interface IssuedToken {
  token: string;
  expiresIn: string;
}

export function signAccessToken(ctx: AuthContext, expiresIn: string = env.JWT_EXPIRES_IN): IssuedToken {
  const payload: Record<string, unknown> = { role: ctx.role };
  if (ctx.actorId) payload.aid = ctx.actorId;
  const token = jwt.sign(payload, env.JWT_SECRET, {
    algorithm: 'HS256',
    subject: ctx.userId,
    issuer: env.JWT_ISSUER,
    expiresIn: expiresIn as SignOptions['expiresIn'],
  });
  return { token, expiresIn };
}

export function verifyAccessToken(token: string): AuthContext {
  let decoded: unknown;
  try {
    decoded = jwt.verify(token, env.JWT_SECRET, { algorithms: ['HS256'], issuer: env.JWT_ISSUER });
  } catch (err) {
    if (err instanceof jwt.TokenExpiredError) throw AppError.unauthorized('Token has expired', 'TOKEN_EXPIRED');
    throw AppError.unauthorized('Invalid authentication token', 'INVALID_TOKEN');
  }
  const claims = ClaimsSchema.safeParse(decoded);
  if (!claims.success) throw AppError.unauthorized('Invalid authentication token', 'INVALID_TOKEN');
  const { sub, role, aid } = claims.data;
  if (role !== 'admin' && !aid) throw AppError.unauthorized('Invalid authentication token', 'INVALID_TOKEN');
  return { userId: sub, role, actorId: aid };
}

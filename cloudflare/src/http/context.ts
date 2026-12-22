import type { Context, MiddlewareHandler } from 'hono';
import type { AuthContext, RoleName } from '../../../src/common/types/auth';
import { verifyAccessToken } from '../auth/jwt';
import { loadConfig, type Config, type Env } from '../env';
import { AppError } from './errors';

export type AppEnv = { Bindings: Env; Variables: { auth: AuthContext; config: Config } };
export type Ctx = Context<AppEnv>;

export function cfg(c: Ctx): Config {
  let conf = c.get('config');
  if (!conf) {
    conf = loadConfig(c.env);
    c.set('config', conf);
  }
  return conf;
}

export function requireSecrets(conf: Config): { jwtSecret: string; webhookSecret: string } {
  if (!conf.jwtSecret || conf.jwtSecret.length < 32) {
    throw AppError.unavailable('JWT_SECRET is not configured (min 32 characters)', 'CONFIG_ERROR');
  }
  if (!conf.webhookSecret) throw AppError.unavailable('PAYMENT_WEBHOOK_SECRET is not configured', 'CONFIG_ERROR');
  return { jwtSecret: conf.jwtSecret, webhookSecret: conf.webhookSecret };
}

function bearer(c: Ctx): string | undefined {
  const header = c.req.header('authorization');
  if (!header) return undefined;
  const [scheme, token] = header.split(' ');
  if (scheme?.toLowerCase() !== 'bearer' || !token) {
    throw AppError.unauthorized('Authorization header must be "Bearer <token>"', 'INVALID_TOKEN');
  }
  return token.trim();
}

async function verify(c: Ctx, token: string): Promise<AuthContext> {
  const conf = cfg(c);
  const { jwtSecret } = requireSecrets(conf);
  return verifyAccessToken(token, { secret: jwtSecret, issuer: conf.jwtIssuer });
}

/** Verifies the JWT from the Authorization header. */
export const authenticate: MiddlewareHandler<AppEnv> = async (c, next) => {
  const token = bearer(c);
  if (!token) throw AppError.unauthorized();
  c.set('auth', await verify(c, token));
  await next();
};

/** Also accepts ?access_token= (EventSource cannot set headers). SSE endpoint only. */
export const authenticateHeaderOrQuery: MiddlewareHandler<AppEnv> = async (c, next) => {
  const token = bearer(c) ?? c.req.query('access_token') ?? c.req.query('token');
  if (!token) throw AppError.unauthorized();
  c.set('auth', await verify(c, token));
  await next();
};

export function authorize(...roles: RoleName[]): MiddlewareHandler<AppEnv> {
  return async (c, next) => {
    const auth = c.get('auth');
    if (!auth) throw AppError.unauthorized();
    if (!roles.includes(auth.role)) {
      throw AppError.forbidden(`This action requires role: ${roles.join(' or ')}`, 'FORBIDDEN_ROLE');
    }
    await next();
  };
}

export function assertSelf(ctx: AuthContext, role: RoleName, id: string): void {
  if (ctx.role === 'admin') return;
  if (ctx.role !== role || ctx.actorId !== id) {
    throw AppError.forbidden(`You can only act as your own ${role} account`, 'FORBIDDEN_OWNERSHIP');
  }
}

/** Parses a JSON body; malformed JSON is 400 INVALID_JSON (same as the Express app). */
export async function jsonBody(c: Ctx): Promise<unknown> {
  const text = await c.req.text();
  if (text.trim() === '') return undefined;
  try {
    return JSON.parse(text);
  } catch {
    throw AppError.badRequest('Malformed JSON body', 'INVALID_JSON');
  }
}

import type { NextFunction, Request, RequestHandler, Response } from 'express';
import { AppError } from '../common/errors/app-error';
import type { AuthContext, RoleName } from '../common/types/auth';
import { verifyAccessToken } from '../modules/auth/token.service';

function extractBearer(req: Request): string | undefined {
  const header = req.headers.authorization;
  if (!header) return undefined;
  const [scheme, token] = header.split(' ');
  if (scheme?.toLowerCase() !== 'bearer' || !token) {
    throw AppError.unauthorized('Authorization header must be "Bearer <token>"', 'INVALID_TOKEN');
  }
  return token.trim();
}

/** Verifies the JWT from the Authorization header and attaches req.auth. */
export const authenticate: RequestHandler = (req: Request, _res: Response, next: NextFunction) => {
  try {
    const token = extractBearer(req);
    if (!token) throw AppError.unauthorized();
    req.auth = verifyAccessToken(token);
    next();
  } catch (err) {
    next(err);
  }
};

/**
 * Like authenticate, but also accepts ?access_token= because the browser
 * EventSource API cannot set headers. Used only by the SSE endpoint.
 */
export const authenticateHeaderOrQuery: RequestHandler = (req, _res, next) => {
  try {
    let token = extractBearer(req);
    if (!token && typeof req.query.access_token === 'string') token = req.query.access_token;
    if (!token && typeof req.query.token === 'string') token = req.query.token;
    if (!token) throw AppError.unauthorized();
    req.auth = verifyAccessToken(token);
    next();
  } catch (err) {
    next(err);
  }
};

/** Role authorization. Must run after authenticate. */
export function authorize(...roles: RoleName[]): RequestHandler {
  return (req, _res, next) => {
    if (!req.auth) return next(AppError.unauthorized());
    if (!roles.includes(req.auth.role)) {
      return next(AppError.forbidden(`This action requires role: ${roles.join(' or ')}`, 'FORBIDDEN_ROLE'));
    }
    next();
  };
}

export function requireAuth(req: Request): AuthContext {
  if (!req.auth) throw AppError.unauthorized();
  return req.auth;
}

/** Ownership check for /:id routes scoped to the caller's own profile (e.g. /riders/:id). */
export function assertSelf(ctx: AuthContext, role: RoleName, id: string): void {
  if (ctx.role === 'admin') return;
  if (ctx.role !== role || ctx.actorId !== id) {
    throw AppError.forbidden(`You can only act as your own ${role} account`, 'FORBIDDEN_OWNERSHIP');
  }
}

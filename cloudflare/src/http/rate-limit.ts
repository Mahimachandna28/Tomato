import type { MiddlewareHandler } from 'hono';
import type { AppEnv } from './context';
import { AppError } from './errors';

/**
 * Rate limiting with the Workers Rate Limiting binding (fixed 60 s windows,
 * counted per Cloudflare location). Same policies, keys and 429 body as the
 * Node backend's Redis limiter. If the binding is not configured the request
 * is allowed, as the Node limiter does when Redis is unavailable.
 */
export interface RateLimiter {
  limit(options: { key: string }): Promise<{ success: boolean }>;
}

type KeyStrategy = 'ip' | 'user' | 'param:id';

export const POLICIES = {
  auth: { binding: 'RL_AUTH', name: 'auth', limit: 20, key: 'ip' },
  orderCreate: { binding: 'RL_ORDER_CREATE', name: 'order_create', limit: 60, key: 'user' },
  location: { binding: 'RL_LOCATION', name: 'location', limit: 120, key: 'param:id' },
  support: { binding: 'RL_SUPPORT', name: 'support', limit: 20, key: 'user' },
  webhook: { binding: 'RL_WEBHOOK', name: 'webhook', limit: 6000, key: 'ip' },
  evalActors: { binding: 'RL_EVAL', name: 'eval_actors', limit: 60, key: 'ip' },
  geocode: { binding: 'RL_GEOCODE', name: 'geocode', limit: 20, key: 'ip' },
} as const satisfies Record<string, { binding: string; name: string; limit: number; key: KeyStrategy }>;

export function rateLimit(policy: (typeof POLICIES)[keyof typeof POLICIES]): MiddlewareHandler<AppEnv> {
  return async (c, next) => {
    const limiter = c.env[policy.binding] as RateLimiter | undefined;
    if (!limiter) return next();
    const strategy: KeyStrategy = policy.key;
    const ip = c.req.header('cf-connecting-ip') ?? 'unknown';
    const auth = c.var.auth;
    const key =
      strategy === 'user' && auth
        ? `u:${auth.userId}`
        : strategy === 'param:id' && c.req.param('id')
          ? `r:${c.req.param('id')}`
          : `ip:${ip}`;
    let ok = true;
    try {
      ok = (await limiter.limit({ key: `${policy.name}:${key}` })).success;
    } catch {
      ok = true; // limiter unavailable: allow, like the Node backend
    }
    if (!ok) {
      c.header('Retry-After', '60');
      c.header('RateLimit-Limit', String(policy.limit));
      throw AppError.tooManyRequests(`Rate limit exceeded for ${policy.name}; retry later`, {
        policy: policy.name,
        limit: policy.limit,
      });
    }
    return next();
  };
}

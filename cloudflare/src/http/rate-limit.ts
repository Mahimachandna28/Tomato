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
  // Evaluator customers only (POST /api/orders): load tests place hundreds of orders a minute
  // from a few customers. Separate counters, so evaluator traffic never uses real users'
  // budgets; the per-IP cap bounds the total even if many evaluator customers are created.
  evalOrderCreate: { binding: 'RL_ORDER_CREATE_EVAL', name: 'eval_order_create', limit: 600, key: 'user' },
  evalOrderCreateIp: { binding: 'RL_ORDER_CREATE_EVAL_IP', name: 'eval_order_create_ip', limit: 1200, key: 'ip' },
  location: { binding: 'RL_LOCATION', name: 'location', limit: 120, key: 'param:id' },
  support: { binding: 'RL_SUPPORT', name: 'support', limit: 20, key: 'user' },
  webhook: { binding: 'RL_WEBHOOK', name: 'webhook', limit: 6000, key: 'ip' },
  evalActors: { binding: 'RL_EVAL', name: 'eval_actors', limit: 60, key: 'ip' },
  geocode: { binding: 'RL_GEOCODE', name: 'geocode', limit: 20, key: 'ip' },
} as const satisfies Record<string, { binding: string; name: string; limit: number; key: KeyStrategy }>;

/**
 * Exact limit backed by D1 (fixed 60 s windows, one atomic upsert per request),
 * keyed by client IP or, for 'user' policies, by the signed-in user. Same 429 body
 * and headers as rateLimit(). Used where a burst past the limit matters (evaluator
 * actor creation and evaluator order creation): the Workers binding is approximate
 * per location and lets bursts through. If the counter table is not there yet
 * (deploy before migration 0008), it falls back to the binding.
 */
export function strictRateLimit(policy: (typeof POLICIES)[keyof typeof POLICIES]): MiddlewareHandler<AppEnv> {
  const fallback = rateLimit(policy);
  return async (c, next) => {
    const ip = c.req.header('cf-connecting-ip') ?? 'unknown';
    const auth = c.var.auth;
    const subject = policy.key === 'user' && auth ? `u:${auth.userId}` : `ip:${ip}`;
    const now = Date.now();
    const windowStart = now - (now % STRICT_WINDOW_MS);
    let count: number;
    try {
      const row = await c.env.DB.prepare(
        `INSERT INTO rate_limit_windows (key, window_start, count) VALUES (?, ?, 1)
           ON CONFLICT (key, window_start) DO UPDATE SET count = count + 1
         RETURNING count`,
      )
        .bind(`${policy.name}:${subject}`, windowStart)
        .first<{ count: number }>();
      count = row?.count ?? 1;
    } catch (err) {
      if (/no such table/i.test(String(err))) return fallback(c, next);
      throw err;
    }
    if (count > policy.limit) {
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

export const STRICT_WINDOW_MS = 60_000;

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

/**
 * POST /api/orders. Real customers keep `orderCreate` (60 a minute per user, Workers
 * binding, unchanged). Evaluator customers (customers.is_eval = 1, created by
 * POST /api/eval/actors) use their own, higher limits: 600 a minute per customer and
 * 1,200 a minute per client IP, both exact D1 counters (the binding's per-location
 * approximation let evaluator bursts far past these on staging). Runs after
 * authenticate and authorize('customer'); one primary-key read for the realm.
 */
export function orderCreateRateLimit(): MiddlewareHandler<AppEnv> {
  // Exact D1 counter per customer (60/min), like the evaluator limits; the binding is only the
  // fallback when the table is missing.
  const real = strictRateLimit(POLICIES.orderCreate);
  const evalUser = strictRateLimit(POLICIES.evalOrderCreate);
  const evalIp = strictRateLimit(POLICIES.evalOrderCreateIp);
  return async (c, next) => {
    const auth = c.var.auth;
    const isEval =
      auth?.role === 'customer' && auth.actorId
        ? (
            await c.env.DB.prepare('SELECT is_eval FROM customers WHERE id = ?')
              .bind(auth.actorId)
              .first<{ is_eval: number }>()
          )?.is_eval === 1
        : false;
    if (!isEval) return real(c, next);
    return evalIp(c, async () => {
      await evalUser(c, next);
    });
  };
}

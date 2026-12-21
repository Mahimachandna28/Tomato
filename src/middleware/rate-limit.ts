import type { Request, RequestHandler } from 'express';
import type { Redis } from 'ioredis';
import { env } from '../config/env';
import { logger } from '../config/logger';
import { AppError } from '../common/errors/app-error';
import { metrics } from '../common/utils/metrics';
import { redis } from '../database/redis';

/**
 * Redis sliding-window rate limiter (two fixed windows, weighted), shared by
 * every API instance. One Lua call per request: atomic, no races between
 * instances, and the Redis clock is the only clock.
 *
 *   estimate = previous_window_count * (1 - elapsed_fraction) + current_count
 *
 * Rejected requests are not counted, so a client that backs off recovers.
 * If Redis is unreachable the limiter fails OPEN (availability over strictness).
 */
const SLIDING_WINDOW = `
local window = tonumber(ARGV[1])
local limit = tonumber(ARGV[2])
local t = redis.call('TIME')
local now = tonumber(t[1]) * 1000 + math.floor(tonumber(t[2]) / 1000)
local idx = math.floor(now / window)
local cur_key = KEYS[1] .. ':' .. idx
local prev_key = KEYS[1] .. ':' .. (idx - 1)
local cur = tonumber(redis.call('GET', cur_key) or '0')
local prev = tonumber(redis.call('GET', prev_key) or '0')
local elapsed = (now % window) / window
local estimate = prev * (1 - elapsed) + cur
local reset_ms = window - (now % window)
if estimate + 1 > limit then
  return {0, math.floor(estimate), reset_ms}
end
redis.call('INCR', cur_key)
redis.call('PEXPIRE', cur_key, window * 2)
return {1, math.floor(estimate + 1), reset_ms}
`;

interface RateLimitRedis extends Redis {
  tlRateLimit(key: string, windowMs: string, limit: string): Promise<[number, number, number]>;
}

function scripted(client: Redis): RateLimitRedis {
  const c = client as RateLimitRedis;
  if (!('tlRateLimit' in c)) client.defineCommand('tlRateLimit', { numberOfKeys: 1, lua: SLIDING_WINDOW });
  return c;
}

export interface RateLimitResult {
  allowed: boolean;
  count: number;
  limit: number;
  resetMs: number;
}

export async function consume(policy: string, id: string, limit: number, windowMs = 60_000): Promise<RateLimitResult> {
  const [ok, count, resetMs] = await scripted(redis).tlRateLimit(
    `tl:rl:${policy}:${id}`,
    String(windowMs),
    String(limit),
  );
  return { allowed: ok === 1, count, limit, resetMs };
}

export type KeyStrategy = 'ip' | 'user' | 'param:id';

function keyFor(req: Request, strategy: KeyStrategy): string {
  if (strategy === 'user' && req.auth) return `u:${req.auth.userId}`;
  if (strategy === 'param:id' && typeof req.params.id === 'string') return `p:${req.params.id}`;
  return `ip:${req.ip ?? req.socket.remoteAddress ?? 'unknown'}`;
}

export interface RateLimitPolicy {
  name: string;
  /** Read at request time so configuration (and tests) can change it. */
  limit: () => number;
  key: KeyStrategy;
  windowMs?: number;
}

export const POLICIES = {
  general: { name: 'general', limit: () => env.RATE_LIMIT_GENERAL_PER_MIN, key: 'ip' },
  auth: { name: 'auth', limit: () => env.RATE_LIMIT_AUTH_PER_MIN, key: 'ip' },
  orderCreate: { name: 'order_create', limit: () => env.RATE_LIMIT_ORDER_CREATE_PER_MIN, key: 'user' },
  location: { name: 'location', limit: () => env.RATE_LIMIT_LOCATION_PER_MIN, key: 'param:id' },
  support: { name: 'support', limit: () => env.RATE_LIMIT_SUPPORT_PER_MIN, key: 'user' },
  webhook: { name: 'webhook', limit: () => env.RATE_LIMIT_WEBHOOK_PER_MIN, key: 'ip' },
} as const satisfies Record<string, RateLimitPolicy>;

export function rateLimit(policy: RateLimitPolicy): RequestHandler {
  return (req, res, next) => {
    if (!env.RATE_LIMIT_ENABLED) return next();
    const limit = policy.limit();
    consume(policy.name, keyFor(req, policy.key), limit, policy.windowMs)
      .then((r) => {
        res.setHeader('RateLimit-Limit', String(limit));
        res.setHeader('RateLimit-Remaining', String(Math.max(0, limit - r.count)));
        res.setHeader('RateLimit-Reset', String(Math.ceil(r.resetMs / 1000)));
        if (r.allowed) return next();
        metrics.rateLimited.inc({ policy: policy.name });
        res.setHeader('Retry-After', String(Math.max(1, Math.ceil(r.resetMs / 1000))));
        next(
          AppError.tooManyRequests(`Rate limit exceeded for ${policy.name}; retry later`, {
            policy: policy.name,
            limit,
          }),
        );
      })
      .catch((err: unknown) => {
        logger.warn({ err: (err as Error).message, policy: policy.name }, 'rate limiter unavailable; allowing request');
        next();
      });
  };
}

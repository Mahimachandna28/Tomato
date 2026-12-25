// Free-tier protection for the AI provider. Two things, both stored in D1 (rate_limit_windows,
// migration 0008) so every isolate and location shares them:
//
// 1. A budget: every model call is counted per minute and per provider day, and a call that
//    would pass the configured limit is not made. The limits sit below the provider's free
//    tier, so the provider's own 429 is the exception, not the rule.
// 2. A cooldown: after a 429 the provider is not called again until the wait it asked for
//    has passed (or a default). Requests in the meantime get the deterministic answer at once,
//    without spending latency or quota on a call that would fail.
//
// Neither ever blocks the support answer: when the AI is skipped, the deterministic,
// data-grounded answer is returned with a fallback_reason.
import type { Config } from '../env';

const MINUTE_MS = 60_000;
const DAY_MS = 86_400_000;
/** Without a provider hint: wait this long after a per-minute 429. */
export const DEFAULT_COOLDOWN_MS = 60_000;
/** After a per-day quota 429, try again at most hourly (Gemini's free-tier day ends at midnight Pacific). */
export const DAY_QUOTA_COOLDOWN_MS = 3_600_000;
const MAX_COOLDOWN_MS = 3_600_000;
const MIN_COOLDOWN_MS = 5_000;

export class AiBudgetError extends Error {
  constructor(readonly window: 'minute' | 'day') {
    super(`AI call budget for this ${window} is used up`);
    this.name = 'AiBudgetError';
  }
}

/** Gemini's free-tier quota day is the Pacific calendar day; the key changes at its midnight. */
export function providerDay(now: number): { key: string; start: number } {
  const key = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'America/Los_Angeles',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(new Date(now));
  const [y, m, d] = key.split('-').map(Number) as [number, number, number];
  return { key, start: Date.UTC(y, m - 1, d) };
}

const missingTable = (err: unknown) => /no such table/i.test(String(err));

/** Epoch ms until which the provider must not be called, or null. */
export async function cooldownUntil(db: D1Database, provider: string, now = Date.now()): Promise<number | null> {
  try {
    const row = await db
      .prepare('SELECT MAX(window_start) AS until FROM rate_limit_windows WHERE key = ? AND window_start > ?')
      .bind(`ai_cooldown:${provider}`, now)
      .first<{ until: number | null }>();
    return row?.until ?? null;
  } catch (err) {
    if (missingTable(err)) return null;
    throw err;
  }
}

/** How long to stay away after a 429, from the provider's own hint when it gave one. */
export function cooldownMs(err: { retryAfterMs?: number | null; quotaScope?: string | null }): number {
  if (err.quotaScope === 'day') return DAY_QUOTA_COOLDOWN_MS;
  const hint = typeof err.retryAfterMs === 'number' && err.retryAfterMs > 0 ? err.retryAfterMs : DEFAULT_COOLDOWN_MS;
  return Math.min(MAX_COOLDOWN_MS, Math.max(MIN_COOLDOWN_MS, hint));
}

export async function startCooldown(db: D1Database, provider: string, ms: number, now = Date.now()): Promise<number> {
  const until = now + ms;
  try {
    await db
      .prepare('INSERT OR IGNORE INTO rate_limit_windows (key, window_start, count) VALUES (?, ?, 1)')
      .bind(`ai_cooldown:${provider}`, until)
      .run();
  } catch (err) {
    if (!missingTable(err)) throw err;
  }
  return until;
}

/** Tests set small limits; production uses the configured ones. */
let limitsOverride: { perMinute: number; perDay: number } | undefined;
export function setAiBudgetOverride(l: { perMinute: number; perDay: number } | undefined): void {
  limitsOverride = l;
}

/**
 * Counts one model call against the minute and day budgets, atomically. The counter only
 * moves while it is under its limit, so a refused call costs no quota and the count stays exact.
 * Throws AiBudgetError when either budget is used up.
 */
export async function takeAiCall(db: D1Database, conf: Config, provider: string, now = Date.now()): Promise<void> {
  const limits = limitsOverride ?? { perMinute: conf.aiMaxCallsPerMinute, perDay: conf.aiMaxCallsPerDay };
  const minuteStart = now - (now % MINUTE_MS);
  const day = providerDay(now);
  const upsert = (key: string, start: number, limit: number) =>
    db
      .prepare(
        `INSERT INTO rate_limit_windows (key, window_start, count) VALUES (?, ?, 1)
           ON CONFLICT (key, window_start) DO UPDATE SET count = count + 1 WHERE count < ?
         RETURNING count`,
      )
      .bind(key, start, limit);
  let res: D1Result<{ count: number }>[];
  try {
    // Day first: a call refused for the day must not take a minute slot either.
    const dayRes = await upsert(`ai_day:${provider}:${day.key}`, day.start, limits.perDay).all<{ count: number }>();
    if (dayRes.results.length === 0 || limits.perDay <= 0) throw new AiBudgetError('day');
    res = [dayRes, await upsert(`ai_min:${provider}`, minuteStart, limits.perMinute).all<{ count: number }>()];
  } catch (err) {
    if (missingTable(err)) return; // table not migrated yet: the provider's own 429 still protects
    throw err;
  }
  if (res[1]!.results.length === 0 || limits.perMinute <= 0) throw new AiBudgetError('minute');
}

/** Cleanup predicate for the hourly sweep: day counters and cooldowns live longer than minute windows. */
export const AI_DAY_KEY_TTL_MS = 3 * DAY_MS;

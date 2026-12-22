/**
 * D1 helpers. Timestamps are epoch milliseconds from the database clock, so
 * offer expiry is decided by D1, never by a Worker's local clock.
 */
export const NOW_MS = "CAST(unixepoch('subsec') * 1000 AS INTEGER)";

export async function dbNow(db: D1Database): Promise<number> {
  const row = await db.prepare(`SELECT ${NOW_MS} AS now`).first<{ now: number }>();
  if (!row) throw new Error('D1 clock query returned no row');
  return row.now;
}

export const iso = (ms: number | null | undefined): string | null =>
  ms === null || ms === undefined ? null : new Date(ms).toISOString();

export const uuid = (): string => crypto.randomUUID();

export function isUniqueViolation(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err);
  return /UNIQUE constraint failed|SQLITE_CONSTRAINT_(UNIQUE|PRIMARYKEY)/i.test(msg);
}

export function isConstraintViolation(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err);
  return /constraint failed|SQLITE_CONSTRAINT/i.test(msg);
}

/** Row count of a D1 statement result. */
export const changes = (r: D1Result): number => r.meta.changes ?? 0;

export const json = (v: unknown): string => JSON.stringify(v ?? {});

export function parseJson<T = Record<string, unknown>>(s: string | null | undefined, fallback: T): T {
  if (!s) return fallback;
  try {
    return JSON.parse(s) as T;
  } catch {
    return fallback;
  }
}

/** Builds an order_events insert (returns id + created_at) for use inside a batch. */
export function orderEventStmt(
  db: D1Database,
  e: {
    orderId: string;
    type: string;
    fromStatus?: string | null;
    toStatus?: string | null;
    actorRole?: string | null;
    actorId?: string | null;
    payload?: Record<string, unknown>;
    at: number;
  },
): D1PreparedStatement {
  return db
    .prepare(
      `INSERT INTO order_events (order_id, type, from_status, to_status, actor_role, actor_id, payload, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .bind(
      e.orderId,
      e.type,
      e.fromStatus ?? null,
      e.toStatus ?? null,
      e.actorRole ?? null,
      e.actorId ?? null,
      json(e.payload ?? {}),
      e.at,
    );
}

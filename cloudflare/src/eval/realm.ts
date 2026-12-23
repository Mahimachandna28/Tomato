import type { AuthContext } from '../../../src/common/types/auth';

/**
 * The realm of the signed-in actor: 1 = evaluator actor, 0 = real actor,
 * null = admin (sees both). Evaluator and real actors never interact.
 */
export async function actorRealm(db: D1Database, ctx: AuthContext): Promise<0 | 1 | null> {
  const table =
    ctx.role === 'customer'
      ? 'customers'
      : ctx.role === 'rider'
        ? 'riders'
        : ctx.role === 'restaurant'
          ? 'restaurants'
          : null;
  if (!table || !ctx.actorId) return null;
  const row = await db
    .prepare(`SELECT is_eval FROM ${table} WHERE id = ?`)
    .bind(ctx.actorId)
    .first<{ is_eval: number }>();
  return row?.is_eval === 1 ? 1 : 0;
}

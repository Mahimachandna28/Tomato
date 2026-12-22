import { AppError } from '../../../src/common/errors/app-error';

export { AppError };

export interface ErrorBody {
  success: false;
  error: { code: string; message: string; details?: unknown };
}

export function errorBody(code: string, message: string, details?: unknown): ErrorBody {
  return { success: false, error: details === undefined ? { code, message } : { code, message, details } };
}

/** Structural view of a Zod (v3) schema, so this file does not import zod itself. */
interface Issue {
  path: (string | number)[];
  message: string;
}
interface SafeParser<T> {
  safeParse(data: unknown): { success: true; data: T } | { success: false; error: { issues: Issue[] } };
}

export function zodToAppError(err: { issues: Issue[] }): AppError {
  const issues = err.issues.map((i) => ({ path: i.path.join('.'), message: i.message }));
  const first = issues[0];
  const message = first ? `${first.path ? `${first.path}: ` : ''}${first.message}` : 'Invalid request';
  return AppError.validation(message, { issues });
}

/** Same contract as src/middleware/validate.ts: Zod failures become 400 VALIDATION_ERROR. */
export function parse<Out>(schema: SafeParser<Out>, data: unknown): Out {
  const r = schema.safeParse(data);
  if (!r.success) throw zodToAppError(r.error);
  return r.data;
}

/** AppError as plain data, so it survives Durable Object RPC (class identity does not). */
export interface WireError {
  statusCode: number;
  code: string;
  message: string;
  details?: unknown;
}

export const toWire = (e: AppError): WireError => ({
  statusCode: e.statusCode,
  code: e.code,
  message: e.message,
  ...(e.details !== undefined ? { details: e.details } : {}),
});

export const fromWire = (w: WireError): AppError =>
  new AppError(w.statusCode, w.code, w.message, w.details as Record<string, unknown> | undefined);

export type Result<T> = { ok: true; value: T } | { ok: false; error: WireError };

/** Runs fn and captures AppErrors as data; other errors propagate. */
export async function capture<T>(fn: () => Promise<T>): Promise<Result<T>> {
  try {
    return { ok: true, value: await fn() };
  } catch (err) {
    if (err instanceof AppError) return { ok: false, error: toWire(err) };
    if (err && typeof err === 'object' && 'name' in err && (err as { name: string }).name === 'AppError') {
      return { ok: false, error: toWire(err as AppError) };
    }
    throw err;
  }
}

export function unwrap<T>(r: Result<T>): T {
  if (r.ok) return r.value;
  throw fromWire(r.error);
}

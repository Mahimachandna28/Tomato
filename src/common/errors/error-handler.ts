import type { ErrorRequestHandler, RequestHandler } from 'express';
import { ZodError } from 'zod';
import { Prisma } from '@prisma/client';
import { AppError, isAppError } from './app-error';
import { reportError } from './error-reporter';

export interface ErrorBody {
  success: false;
  error: { code: string; message: string; details?: unknown };
}

export function errorBody(code: string, message: string, details?: unknown): ErrorBody {
  return { success: false, error: details === undefined ? { code, message } : { code, message, details } };
}

export function zodToAppError(err: ZodError): AppError {
  const issues = err.issues.map((i) => ({ path: i.path.join('.'), message: i.message }));
  const first = issues[0];
  const message = first ? `${first.path ? `${first.path}: ` : ''}${first.message}` : 'Invalid request';
  return AppError.validation(message, { issues });
}

export function toAppError(err: unknown): AppError | null {
  if (isAppError(err)) return err;
  if (err instanceof ZodError) return zodToAppError(err);
  if (err instanceof Prisma.PrismaClientKnownRequestError) {
    if (err.code === 'P2025') return AppError.notFound();
    if (err.code === 'P2002') return AppError.conflict('Resource already exists', 'DUPLICATE');
    if (err.code === 'P2003') return AppError.badRequest('Referenced resource does not exist', 'INVALID_REFERENCE');
  }
  const e = err as { type?: string; status?: number; statusCode?: number };
  if (e && e.type === 'entity.parse.failed') return AppError.badRequest('Malformed JSON body', 'INVALID_JSON');
  if (e && e.type === 'entity.too.large') return new AppError(413, 'PAYLOAD_TOO_LARGE', 'Request body too large');
  return null;
}

export const notFoundHandler: RequestHandler = (req, res) => {
  res.status(404).json(errorBody('ROUTE_NOT_FOUND', `Route ${req.method} ${req.path} not found`));
};

export const errorHandler: ErrorRequestHandler = (err, req, res, _next) => {
  const appErr = toAppError(err);
  if (appErr) {
    if (appErr.statusCode >= 500) reportError(err, { requestId: req.id, path: req.path });
    res.status(appErr.statusCode).json(errorBody(appErr.code, appErr.message, appErr.details));
    return;
  }
  reportError(err, { requestId: req.id, path: req.path, method: req.method });
  if (res.headersSent) {
    res.end();
    return;
  }
  res.status(500).json(errorBody('INTERNAL_ERROR', 'An unexpected error occurred'));
};

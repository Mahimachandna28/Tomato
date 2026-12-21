export interface ErrorDetails {
  [key: string]: unknown;
}

/**
 * Domain/application error. Every error that leaves the API is rendered as
 * { success: false, error: { code, message, details? } }.
 */
export class AppError extends Error {
  constructor(
    public readonly statusCode: number,
    public readonly code: string,
    message: string,
    public readonly details?: ErrorDetails,
  ) {
    super(message);
    this.name = 'AppError';
  }

  static badRequest(message: string, code = 'BAD_REQUEST', details?: ErrorDetails) {
    return new AppError(400, code, message, details);
  }
  static validation(message: string, details?: ErrorDetails) {
    return new AppError(400, 'VALIDATION_ERROR', message, details);
  }
  static unauthorized(message = 'Authentication required', code = 'UNAUTHORIZED') {
    return new AppError(401, code, message);
  }
  static forbidden(message = 'You do not have access to this resource', code = 'FORBIDDEN') {
    return new AppError(403, code, message);
  }
  static notFound(message = 'Resource not found', code = 'NOT_FOUND') {
    return new AppError(404, code, message);
  }
  static conflict(message: string, code = 'CONFLICT', details?: ErrorDetails) {
    return new AppError(409, code, message, details);
  }
  static gone(message: string, code = 'GONE', details?: ErrorDetails) {
    return new AppError(410, code, message, details);
  }
  static unprocessable(message: string, code = 'UNPROCESSABLE_ENTITY', details?: ErrorDetails) {
    return new AppError(422, code, message, details);
  }
  static tooManyRequests(message = 'Too many requests', details?: ErrorDetails) {
    return new AppError(429, 'RATE_LIMITED', message, details);
  }
  static unavailable(message = 'Service temporarily unavailable', code = 'SERVICE_UNAVAILABLE') {
    return new AppError(503, code, message);
  }
}

export const isAppError = (e: unknown): e is AppError => e instanceof AppError;

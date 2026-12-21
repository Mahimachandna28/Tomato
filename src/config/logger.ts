import pino from 'pino';
import { env } from './env';

/**
 * Structured JSON logger. Secrets are redacted defensively even though the
 * codebase never logs them intentionally.
 */
export const logger = pino({
  level: env.NODE_ENV === 'test' ? (process.env.LOG_LEVEL ?? 'silent') : env.LOG_LEVEL,
  base: { service: 'tomato-live', pid: process.pid },
  redact: {
    paths: [
      'req.headers.authorization',
      'req.headers["x-signature"]',
      'req.headers.cookie',
      '*.password',
      '*.passwordHash',
      '*.token',
      'password',
      'token',
      'secret',
    ],
    censor: '[REDACTED]',
  },
  timestamp: pino.stdTimeFunctions.isoTime,
});

export type Logger = typeof logger;

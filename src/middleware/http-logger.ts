import pinoHttp from 'pino-http';
import { logger } from '../config/logger';
import { genRequestId } from './request-id';

export const httpLogger = pinoHttp({
  logger,
  genReqId: genRequestId,
  customLogLevel: (_req, res, err) => {
    if (err || res.statusCode >= 500) return 'error';
    if (res.statusCode >= 400) return 'warn';
    return 'info';
  },
  // GPS pings and health probes are very frequent: keep them at debug.
  autoLogging: {
    ignore: (req) => req.url === '/health' || req.url === '/ready',
  },
  serializers: {
    req: (req: { id: unknown; method: string; url: string }) => ({ id: req.id, method: req.method, url: req.url }),
    res: (res: { statusCode: number }) => ({ statusCode: res.statusCode }),
  },
});

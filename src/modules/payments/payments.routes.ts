import express, { Router } from 'express';
import { asyncHandler } from '../../common/utils/async-handler';
import { POLICIES, rateLimit } from '../../middleware/rate-limit';
import { paymentsController } from './payments.controller';

/**
 * Mounted BEFORE the global JSON parser: express.raw keeps the exact bytes
 * received so the HMAC is computed over the raw body, not re-serialized JSON.
 */
export const paymentsWebhookRouter = Router();

paymentsWebhookRouter.post(
  '/api/payments/webhook',
  rateLimit(POLICIES.webhook),
  express.raw({ type: () => true, limit: '64kb' }),
  asyncHandler(paymentsController.webhook),
);

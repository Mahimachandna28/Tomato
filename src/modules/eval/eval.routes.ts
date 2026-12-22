import { timingSafeEqual } from 'node:crypto';
import { Router, type RequestHandler } from 'express';
import { env } from '../../config/env';
import { AppError } from '../../common/errors/app-error';
import { asyncHandler } from '../../common/utils/async-handler';
import { authenticate, authorize, requireAuth } from '../../middleware/auth';
import { parse } from '../../middleware/validate';
import { uuidParam } from '../../common/validators/common';
import { simulatePaymentSucceeded } from './demo-payment';
import { CreateActorsSchema } from './eval.schemas';
import { createEvalActors } from './eval.service';

/** Evaluation hooks exist only with EVAL_MODE=true; otherwise they 404 like any unknown route. */
const requireEvalMode: RequestHandler = (req, _res, next) => {
  // Skip this router entirely so the request reaches the global 404 handler.
  if (!env.EVAL_MODE) return next('router');
  if (env.EVAL_API_KEY) {
    const given = Buffer.from(String(req.header('x-eval-key') ?? ''));
    const expected = Buffer.from(env.EVAL_API_KEY);
    if (given.length !== expected.length || !timingSafeEqual(given, expected)) {
      return next(AppError.unauthorized('Missing or invalid X-Eval-Key', 'EVAL_KEY_INVALID'));
    }
  }
  next();
};

export const evalRouter = Router();

evalRouter.use(requireEvalMode);
evalRouter.post(
  '/actors',
  asyncHandler(async (req, res) => {
    const input = parse(CreateActorsSchema, req.body ?? {});
    res.status(201).json(await createEvalActors(input));
  }),
);

/** Demo payment provider for the web app: signs and applies a payment.succeeded event. */
evalRouter.post(
  '/payments/:orderId/succeed',
  authenticate,
  authorize('customer', 'admin'),
  asyncHandler(async (req, res) => {
    const orderId = parse(uuidParam('order id'), req.params.orderId);
    res.json(await simulatePaymentSucceeded(requireAuth(req), orderId));
  }),
);

import { Router } from 'express';
import { asyncHandler } from '../../common/utils/async-handler';
import { POLICIES, rateLimit } from '../../middleware/rate-limit';
import { authenticate, authorize } from '../../middleware/auth';
import { supportController } from './support.controller';

export const supportRouter = Router();

supportRouter.post(
  '/ask',
  authenticate,
  authorize('customer', 'admin'),
  rateLimit(POLICIES.support),
  asyncHandler(supportController.ask),
);
supportRouter.get('/delays', authenticate, authorize('admin'), asyncHandler(supportController.delays));

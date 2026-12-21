import { Router } from 'express';
import { asyncHandler } from '../../common/utils/async-handler';
import { POLICIES, rateLimit } from '../../middleware/rate-limit';
import { authenticate, authenticateHeaderOrQuery, authorize } from '../../middleware/auth';
import { trackingController } from '../tracking/tracking.controller';
import { ordersController } from './orders.controller';

export const ordersRouter = Router();

ordersRouter.post(
  '/',
  authenticate,
  authorize('customer'),
  rateLimit(POLICIES.orderCreate),
  asyncHandler(ordersController.create),
);
ordersRouter.get('/', authenticate, asyncHandler(ordersController.list));
ordersRouter.get('/:id/track', authenticateHeaderOrQuery, asyncHandler(trackingController.track));
ordersRouter.get('/:id/eta', authenticate, asyncHandler(ordersController.eta));
ordersRouter.get('/:id', authenticate, asyncHandler(ordersController.get));
ordersRouter.post('/:id/status', authenticate, asyncHandler(ordersController.updateStatus));

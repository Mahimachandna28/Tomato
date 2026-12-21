import { Router } from 'express';
import { asyncHandler } from '../../common/utils/async-handler';
import { POLICIES, rateLimit } from '../../middleware/rate-limit';
import { authenticate, authorize } from '../../middleware/auth';
import { ridersController } from './riders.controller';

export const ridersRouter = Router();

ridersRouter.get('/nearby', authenticate, authorize('admin'), asyncHandler(ridersController.nearby));
ridersRouter.post(
  '/:id/location',
  authenticate,
  authorize('rider'),
  rateLimit(POLICIES.location),
  asyncHandler(ridersController.updateLocation),
);
ridersRouter.get('/:id/offers', authenticate, authorize('rider', 'admin'), asyncHandler(ridersController.listOffers));
ridersRouter.post(
  '/:id/offers/:offerId/accept',
  authenticate,
  authorize('rider'),
  asyncHandler(ridersController.acceptOffer),
);
ridersRouter.post(
  '/:id/offers/:offerId/reject',
  authenticate,
  authorize('rider'),
  asyncHandler(ridersController.rejectOffer),
);
ridersRouter.get('/:id', authenticate, authorize('rider', 'admin'), asyncHandler(ridersController.getProfile));

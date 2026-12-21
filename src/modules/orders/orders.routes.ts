import { Router } from 'express';
import { asyncHandler } from '../../common/utils/async-handler';
import { authenticate, authorize } from '../../middleware/auth';
import { ordersController } from './orders.controller';

export const ordersRouter = Router();

ordersRouter.post('/', authenticate, authorize('customer'), asyncHandler(ordersController.create));
ordersRouter.get('/', authenticate, asyncHandler(ordersController.list));
ordersRouter.get('/:id', authenticate, asyncHandler(ordersController.get));
ordersRouter.post('/:id/status', authenticate, asyncHandler(ordersController.updateStatus));

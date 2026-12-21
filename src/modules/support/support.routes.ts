import { Router } from 'express';
import { asyncHandler } from '../../common/utils/async-handler';
import { authenticate, authorize } from '../../middleware/auth';
import { supportController } from './support.controller';

export const supportRouter = Router();

supportRouter.post('/ask', authenticate, authorize('customer', 'admin'), asyncHandler(supportController.ask));
supportRouter.get('/delays', authenticate, authorize('admin'), asyncHandler(supportController.delays));

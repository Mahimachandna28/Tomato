import { Router } from 'express';
import { asyncHandler } from '../../common/utils/async-handler';
import { authenticate } from '../../middleware/auth';
import { POLICIES, rateLimit } from '../../middleware/rate-limit';
import { authController } from './auth.controller';

export const authRouter = Router();

authRouter.post('/register', rateLimit(POLICIES.auth), asyncHandler(authController.register));
authRouter.post('/login', rateLimit(POLICIES.auth), asyncHandler(authController.login));
authRouter.get('/me', authenticate, asyncHandler(authController.me));

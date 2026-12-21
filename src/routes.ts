import { Router } from 'express';
import { authRouter } from './modules/auth/auth.routes';

export function createApiRouter(): Router {
  const api = Router();
  api.use('/auth', authRouter);
  return api;
}

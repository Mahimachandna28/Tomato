import { Router } from 'express';
import { authRouter } from './modules/auth/auth.routes';
import { ordersRouter } from './modules/orders/orders.routes';

export function createApiRouter(): Router {
  const api = Router();
  api.use('/auth', authRouter);
  api.use('/orders', ordersRouter);
  return api;
}

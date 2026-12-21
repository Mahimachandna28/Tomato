import { Router } from 'express';
import { authRouter } from './modules/auth/auth.routes';
import { ordersRouter } from './modules/orders/orders.routes';
import { ridersRouter } from './modules/riders/riders.routes';

export function createApiRouter(): Router {
  const api = Router();
  api.use('/auth', authRouter);
  api.use('/orders', ordersRouter);
  api.use('/riders', ridersRouter);
  return api;
}

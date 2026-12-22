import { restaurantsRouter } from './modules/restaurants/restaurants.routes';
import { Router } from 'express';
import { authRouter } from './modules/auth/auth.routes';
import { evalRouter } from './modules/eval/eval.routes';
import { ordersRouter } from './modules/orders/orders.routes';
import { ridersRouter } from './modules/riders/riders.routes';
import { supportRouter } from './modules/support/support.routes';

export function createApiRouter(): Router {
  const api = Router();
  api.use('/auth', authRouter);
  api.use('/orders', ordersRouter);
  api.use('/riders', ridersRouter);
  api.use('/restaurants', restaurantsRouter);
  api.use('/support', supportRouter);
  api.use('/eval', evalRouter);
  return api;
}

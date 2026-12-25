import type { Request, Response } from 'express';
import { requireAuth } from '../../middleware/auth';
import { parse } from '../../middleware/validate';
import { uuidParam } from '../../common/validators/common';
import { CreateOrderSchema, ListOrdersQuery, UpdateStatusSchema, normalizeCreateOrderBody } from './orders.schemas';
import { ordersService } from './orders.service';
import { readOptionalIdempotencyKey } from './idempotency';
import { trackingService } from '../tracking/tracking.service';

const orderIdParam = uuidParam('order id');

export const ordersController = {
  async create(req: Request, res: Response) {
    const ctx = requireAuth(req);
    const key = readOptionalIdempotencyKey(req);
    const input = parse(CreateOrderSchema, normalizeCreateOrderBody(req.body));
    const { order, replayed, statusCode } = await ordersService.create(ctx, input, key);
    if (replayed) res.setHeader('Idempotent-Replayed', 'true');
    res.status(statusCode).json(order);
  },

  async get(req: Request, res: Response) {
    const ctx = requireAuth(req);
    const id = parse(orderIdParam, req.params.id);
    res.json(await ordersService.get(ctx, id));
  },

  async eta(req: Request, res: Response) {
    const ctx = requireAuth(req);
    const id = parse(orderIdParam, req.params.id);
    await ordersService.get(ctx, id); // ownership check
    res.json({ order_id: id, ...(await trackingService.etaFor(id, true)) });
  },

  async list(req: Request, res: Response) {
    const ctx = requireAuth(req);
    const query = parse(ListOrdersQuery, req.query);
    res.json({ orders: await ordersService.list(ctx, query) });
  },

  async updateStatus(req: Request, res: Response) {
    const ctx = requireAuth(req);
    const id = parse(orderIdParam, req.params.id);
    const input = parse(UpdateStatusSchema, req.body);
    const { order } = await ordersService.transition(ctx, id, input);
    res.json(order);
  },
};

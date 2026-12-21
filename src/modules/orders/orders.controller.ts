import type { Request, Response } from 'express';
import { requireAuth } from '../../middleware/auth';
import { parse } from '../../middleware/validate';
import { uuidParam } from '../../common/validators/common';
import { CreateOrderSchema, ListOrdersQuery, UpdateStatusSchema, normalizeCreateOrderBody } from './orders.schemas';
import { ordersService } from './orders.service';

const orderIdParam = uuidParam('order id');

export const ordersController = {
  async create(req: Request, res: Response) {
    const ctx = requireAuth(req);
    const input = parse(CreateOrderSchema, normalizeCreateOrderBody(req.body));
    const { order } = await ordersService.create(ctx, input);
    res.status(201).json(order);
  },

  async get(req: Request, res: Response) {
    const ctx = requireAuth(req);
    const id = parse(orderIdParam, req.params.id);
    res.json(await ordersService.get(ctx, id));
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

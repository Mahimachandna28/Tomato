import type { Request, Response } from 'express';
import { assertSelf, requireAuth } from '../../middleware/auth';
import { parse } from '../../middleware/validate';
import { uuidParam } from '../../common/validators/common';
import { LocationPingSchema, NearbyQuery } from './riders.schemas';
import { ridersService } from './riders.service';

const riderIdParam = uuidParam('rider id');

export const ridersController = {
  async updateLocation(req: Request, res: Response) {
    const ctx = requireAuth(req);
    const riderId = parse(riderIdParam, req.params.id);
    const ping = parse(LocationPingSchema, req.body);
    res.json(await ridersService.recordLocation(ctx, riderId, ping));
  },

  async getProfile(req: Request, res: Response) {
    const ctx = requireAuth(req);
    const riderId = parse(riderIdParam, req.params.id);
    assertSelf(ctx, 'rider', riderId);
    res.json(await ridersService.getProfile(riderId));
  },

  async nearby(req: Request, res: Response) {
    const q = parse(NearbyQuery, req.query);
    res.json({ riders: await ridersService.nearby(q.lat, q.lng, q.radius_km, q.limit) });
  },
};

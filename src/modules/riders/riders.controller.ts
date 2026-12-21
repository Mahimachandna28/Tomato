import type { Request, Response } from 'express';
import { assertSelf, requireAuth } from '../../middleware/auth';
import { parse } from '../../middleware/validate';
import { uuidParam } from '../../common/validators/common';
import { LocationPingSchema, NearbyQuery } from './riders.schemas';
import { ridersService } from './riders.service';
import { offersService } from '../dispatch/offers.service';
import { z } from 'zod';

const offerIdParam = uuidParam('offer id');
const RejectBody = z.object({ reason: z.string().trim().max(200).optional() }).default({});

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

  async listOffers(req: Request, res: Response) {
    const ctx = requireAuth(req);
    const riderId = parse(riderIdParam, req.params.id);
    res.json(await offersService.listForRider(ctx, riderId));
  },

  async acceptOffer(req: Request, res: Response) {
    const ctx = requireAuth(req);
    const riderId = parse(riderIdParam, req.params.id);
    const offerId = parse(offerIdParam, req.params.offerId);
    res.json(await offersService.accept(ctx, riderId, offerId));
  },

  async rejectOffer(req: Request, res: Response) {
    const ctx = requireAuth(req);
    const riderId = parse(riderIdParam, req.params.id);
    const offerId = parse(offerIdParam, req.params.offerId);
    const body = parse(RejectBody, req.body ?? {});
    res.json(await offersService.reject(ctx, riderId, offerId, body.reason));
  },

  async nearby(req: Request, res: Response) {
    const q = parse(NearbyQuery, req.query);
    res.json({ riders: await ridersService.nearby(q.lat, q.lng, q.radius_km, q.limit) });
  },
};

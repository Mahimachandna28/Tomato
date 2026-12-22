import { Router } from 'express';
import { prisma } from '../../database/prisma';
import { asyncHandler } from '../../common/utils/async-handler';
import { authenticate } from '../../middleware/auth';

/** Restaurant directory for the customer app (any signed-in user). */
export const restaurantsRouter = Router();

restaurantsRouter.get(
  '/',
  authenticate,
  asyncHandler(async (_req, res) => {
    const rows = await prisma.restaurant.findMany({ orderBy: [{ isOpen: 'desc' }, { name: 'asc' }], take: 200 });
    res.json({
      restaurants: rows.map((r) => ({
        id: r.id,
        name: r.name,
        address: r.address,
        lat: r.lat,
        lng: r.lng,
        prep_minutes: r.prepMinutes,
        is_open: r.isOpen,
      })),
    });
  }),
);

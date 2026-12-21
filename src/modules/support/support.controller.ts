import type { Request, Response } from 'express';
import { requireAuth } from '../../middleware/auth';
import { parse } from '../../middleware/validate';
import { AskSchema, DelaysQuery } from './support.schemas';
import { supportService } from './support.service';

export const supportController = {
  async ask(req: Request, res: Response) {
    const ctx = requireAuth(req);
    const input = parse(AskSchema, req.body);
    res.json(await supportService.ask(ctx, input));
  },

  async delays(req: Request, res: Response) {
    const query = parse(DelaysQuery, req.query);
    res.json(await supportService.delays(query));
  },
};

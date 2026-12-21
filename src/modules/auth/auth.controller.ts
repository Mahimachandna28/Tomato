import type { Request, Response } from 'express';
import { parse } from '../../middleware/validate';
import { requireAuth } from '../../middleware/auth';
import { LoginSchema, RegisterSchema } from './auth.schemas';
import { authService } from './auth.service';

export const authController = {
  async register(req: Request, res: Response) {
    const input = parse(RegisterSchema, req.body);
    res.status(201).json(await authService.register(input));
  },
  async login(req: Request, res: Response) {
    const input = parse(LoginSchema, req.body);
    res.json(await authService.login(input));
  },
  async me(req: Request, res: Response) {
    res.json({ user: await authService.me(requireAuth(req)) });
  },
};

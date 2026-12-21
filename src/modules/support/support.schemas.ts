import { z } from 'zod';

export const AskSchema = z
  .object({
    question: z.string().trim().min(1, 'question is required').max(1000),
    order_id: z.string().uuid().optional(),
    orderId: z.string().uuid().optional(),
  })
  .transform(({ question, order_id, orderId }) => ({ question, order_id: order_id ?? orderId }));

export const DelaysQuery = z.object({
  reason: z.string().max(64).optional(),
  limit: z.coerce.number().int().min(1).max(200).default(50),
});

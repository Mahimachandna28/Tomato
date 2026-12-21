import { z } from 'zod';

export const WebhookEventSchema = z.object({
  id: z.string().trim().min(1).max(255),
  type: z.string().trim().min(1).max(100),
  data: z
    .object({
      order_id: z.string().trim().min(1).max(255),
      amount: z.number({ invalid_type_error: 'data.amount must be a number' }).finite(),
    })
    .passthrough(),
});
export type WebhookEvent = z.infer<typeof WebhookEventSchema>;

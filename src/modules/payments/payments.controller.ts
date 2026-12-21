import type { Request, Response } from 'express';
import { env } from '../../config/env';
import { AppError } from '../../common/errors/app-error';
import { logger } from '../../config/logger';
import { parse } from '../../middleware/validate';
import { WebhookEventSchema } from './payments.schemas';
import { paymentsService } from './payments.service';
import { verifySignature } from './webhook-signature';
import { metrics } from '../../common/utils/metrics';

const REASON_MESSAGES = {
  SIGNATURE_MISSING: 'X-Signature header is required',
  SIGNATURE_MALFORMED: 'X-Signature header is malformed; expected t=<unix seconds>,v1=<hex>',
  TIMESTAMP_OUT_OF_TOLERANCE: 'Signature timestamp is outside the allowed tolerance',
  INVALID_SIGNATURE: 'Signature verification failed',
} as const;

export const paymentsController = {
  async webhook(req: Request, res: Response) {
    const raw = Buffer.isBuffer(req.body) ? req.body : Buffer.alloc(0);
    const verified = verifySignature({
      header: req.header('X-Signature'),
      rawBody: raw,
      secret: env.PAYMENT_WEBHOOK_SECRET,
      toleranceSeconds: env.PAYMENT_WEBHOOK_TOLERANCE_SECONDS,
    });
    if (!verified.ok) {
      metrics.webhookRejected.inc({ reason: verified.reason });
      logger.warn({ reason: verified.reason, requestId: req.id }, 'payment webhook rejected');
      throw AppError.unauthorized(REASON_MESSAGES[verified.reason], verified.reason);
    }

    let json: unknown;
    try {
      json = JSON.parse(raw.toString('utf8'));
    } catch {
      throw AppError.badRequest('Webhook body must be valid JSON', 'INVALID_JSON');
    }
    const event = parse(WebhookEventSchema, json);
    const outcome = await paymentsService.handleVerifiedEvent(event, verified.timestamp);
    metrics.webhookProcessed.inc({ outcome: outcome.kind });

    switch (outcome.kind) {
      case 'processed':
        res.json({
          received: true,
          event_id: event.id,
          status: 'processed',
          order_id: outcome.orderId,
          payment_status: outcome.paymentStatus,
          order_status: outcome.orderStatus,
        });
        return;
      case 'ignored':
        res.json({
          received: true,
          event_id: event.id,
          status: 'ignored',
          reason: outcome.reason,
          order_id: outcome.orderId,
        });
        return;
      case 'duplicate':
        throw AppError.conflict(`Event ${event.id} has already been received`, 'DUPLICATE_EVENT');
      case 'order_not_found':
        throw AppError.notFound(`Order ${event.data.order_id} not found`, 'ORDER_NOT_FOUND');
      case 'amount_mismatch':
        throw AppError.unprocessable('Payment amount does not match the order total', 'AMOUNT_MISMATCH', {
          expected: outcome.expected,
          received: outcome.received,
        });
    }
  },
};

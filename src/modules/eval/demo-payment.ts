import { randomUUID } from 'node:crypto';
import { env } from '../../config/env';
import { AppError } from '../../common/errors/app-error';
import type { AuthContext } from '../../common/types/auth';
import { prisma } from '../../database/prisma';
import { WebhookEventSchema } from '../payments/payments.schemas';
import { paymentsService } from '../payments/payments.service';
import { buildSignatureHeader, verifySignature } from '../payments/webhook-signature';

/**
 * Demo payment provider (EVAL_MODE only) so the web app can pay without
 * holding the webhook secret. It produces exactly what the real provider
 * sends — a payment.succeeded event signed with PAYMENT_WEBHOOK_SECRET — and
 * runs it through the same signature verification and webhook handler.
 */
export async function simulatePaymentSucceeded(ctx: AuthContext, orderId: string) {
  const order = await prisma.order.findUnique({ where: { id: orderId } });
  if (!order) throw AppError.notFound('Order not found', 'ORDER_NOT_FOUND');
  if (ctx.role !== 'admin' && !(ctx.role === 'customer' && order.customerId === ctx.actorId)) {
    throw AppError.forbidden('You can only pay for your own orders', 'FORBIDDEN_OWNERSHIP');
  }

  const event = {
    id: `evt_demo_${randomUUID()}`,
    type: 'payment.succeeded',
    data: { order_id: order.id, amount: order.total },
  };
  const raw = Buffer.from(JSON.stringify(event));
  const verified = verifySignature({
    header: buildSignatureHeader(env.PAYMENT_WEBHOOK_SECRET, raw),
    rawBody: raw,
    secret: env.PAYMENT_WEBHOOK_SECRET,
    toleranceSeconds: env.PAYMENT_WEBHOOK_TOLERANCE_SECONDS,
  });
  if (!verified.ok) throw new Error(`demo payment signature failed: ${verified.reason}`);

  const outcome = await paymentsService.handleVerifiedEvent(WebhookEventSchema.parse(event), verified.timestamp);
  switch (outcome.kind) {
    case 'processed':
      return {
        event_id: event.id,
        status: 'processed',
        payment_status: outcome.paymentStatus,
        order_status: outcome.orderStatus,
      };
    case 'ignored':
      return { event_id: event.id, status: 'ignored', reason: outcome.reason };
    default:
      throw AppError.conflict(`Payment could not be applied (${outcome.kind})`, 'PAYMENT_NOT_APPLIED');
  }
}

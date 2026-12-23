import { api, ApiError } from './api';

/** Razorpay Checkout (test mode). The browser only ever sees the key id. */
export interface PaymentConfig {
  provider: 'razorpay';
  enabled: boolean;
  mode: 'test' | 'live';
  key_id: string | null;
  reason: string | null;
}
interface RzpOrder {
  key_id: string;
  order_id: string;
  razorpay_order_id: string;
  amount: number;
  currency: string;
  mode: 'test' | 'live';
  prefill: { name: string; email: string; contact: string };
}
export type PayResult =
  | { kind: 'paid'; payment_status: string }
  /** Razorpay accepted the payment but the server could not confirm it yet: the signed webhook will. */
  | { kind: 'confirming' }
  | { kind: 'cancelled' }
  | { kind: 'failed'; reason: string };

declare global {
  interface Window {
    Razorpay?: new (opts: Record<string, unknown>) => {
      open(): void;
      on(ev: string, fn: (r: { error?: { code?: string; description?: string } }) => void): void;
    };
  }
}

export async function paymentConfig(): Promise<PaymentConfig> {
  try {
    return await api<PaymentConfig>('GET', '/api/payments/razorpay/config', undefined, { auth: false });
  } catch (e) {
    if (e instanceof ApiError && e.status === 404)
      return { provider: 'razorpay', enabled: false, mode: 'test', key_id: null, reason: 'NOT_AVAILABLE' };
    throw e;
  }
}

let loading: Promise<void> | null = null;
function loadScript(): Promise<void> {
  if (window.Razorpay) return Promise.resolve();
  loading ??= new Promise<void>((resolve, reject) => {
    const s = document.createElement('script');
    s.src = 'https://checkout.razorpay.com/v1/checkout.js';
    s.async = true;
    s.onload = () => resolve();
    s.onerror = () => {
      loading = null;
      reject(new Error('Could not load Razorpay Checkout. Check your connection and try again.'));
    };
    document.head.appendChild(s);
  });
  return loading;
}

/** Creates the Razorpay order on the server, opens Checkout and verifies the result on the server. */
export async function payWithRazorpay(orderId: string, label: string): Promise<PayResult> {
  const [order] = await Promise.all([
    api<RzpOrder>('POST', '/api/payments/razorpay/order', { order_id: orderId }),
    loadScript(),
  ]);
  const Rzp = window.Razorpay;
  if (!Rzp) throw new Error('Razorpay Checkout is unavailable');
  return new Promise<PayResult>((resolve, reject) => {
    let settled = false;
    let lastError: string | null = null;
    const rzp = new Rzp({
      key: order.key_id,
      amount: order.amount,
      currency: order.currency,
      order_id: order.razorpay_order_id,
      name: 'TOMATO',
      description: label,
      prefill: order.prefill,
      notes: { tomato_order_id: orderId },
      theme: { color: '#E5432F' },
      handler: async (r: { razorpay_order_id: string; razorpay_payment_id: string; razorpay_signature: string }) => {
        settled = true;
        try {
          // The server checks the signature and confirms the payment with Razorpay before placing the order.
          const v = await api<{ payment_status: string; confirmation?: string }>(
            'POST',
            '/api/payments/razorpay/verify',
            { order_id: orderId, ...r },
          );
          resolve(
            v.confirmation === 'pending' ? { kind: 'confirming' } : { kind: 'paid', payment_status: v.payment_status },
          );
        } catch (e) {
          reject(e);
        }
      },
      modal: {
        ondismiss: () => {
          if (settled) return;
          settled = true;
          void api('POST', '/api/payments/razorpay/failure', {
            order_id: orderId,
            razorpay_order_id: order.razorpay_order_id,
            reason: lastError ? 'failed' : 'cancelled',
            description: lastError ?? undefined,
          }).catch(() => undefined);
          resolve(lastError ? { kind: 'failed', reason: lastError } : { kind: 'cancelled' });
        },
      },
    });
    // A failed attempt inside the modal: the customer may retry there, so only remember it.
    rzp.on('payment.failed', (r) => {
      lastError = r.error?.description ?? 'Payment failed';
    });
    rzp.open();
  });
}

/** Evaluation-mode test payment: the server signs a real payment.succeeded webhook event. No money moves. */
export function simulatePayment(orderId: string) {
  return api<{ status: string }>('POST', `/api/eval/payments/${orderId}/succeed`, {});
}

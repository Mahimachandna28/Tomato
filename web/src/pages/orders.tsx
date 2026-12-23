import { useEffect, useRef, useState } from 'preact/hooks';
import { DeliveryMap } from '../components/map';
import {
  Empty,
  Link,
  Modal,
  Notice,
  Photo,
  Skeleton,
  Spinner,
  StatusBadge,
  statusLabel,
  useTitle,
  VegMark,
} from '../components/ui';
import { api, ApiError, apiUrl, errorText, session } from '../lib/api';
import { addToCart, cart, clearCart } from '../lib/cart';
import { catalog, loadCatalog } from '../lib/catalog';
import { clock, dateTime, rupees, shortId, timeAgo } from '../lib/format';
import { paymentConfig, payWithRazorpay, simulatePayment, type PaymentConfig } from '../lib/payments';
import { navigate, useRoute } from '../lib/router';
import { useStore } from '../lib/store';
import { toast } from '../lib/toast';
import type { CheckoutView, Eta, LatLng, Order, OrderDetails, OrderStatus } from '../lib/types';

const isFee = (name: string) => /^(Delivery fee|Taxes \(GST)/.test(name);

// ------------------------------------------------------------------ history

export function OrdersPage() {
  useTitle('My orders');
  const [orders, setOrders] = useState<Order[] | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [filter, setFilter] = useState<'all' | 'active' | 'past'>('all');
  const [unpaid, setUnpaid] = useState<CheckoutView['order'][]>([]);
  useEffect(() => {
    api<{ orders: Order[] }>('GET', '/api/orders?limit=100')
      .then((r) => setOrders(r.orders))
      .catch((e) => setErr(errorText(e)));
    if (session.get()?.user?.role === 'customer')
      api<{ checkouts: CheckoutView['order'][] }>('GET', '/api/checkout/sessions')
        .then((r) => setUnpaid(r.checkouts))
        .catch(() => undefined);
  }, []);
  const active = (o: Order) => o.status !== 'DELIVERED' && o.status !== 'CANCELLED';
  const shown = (orders ?? []).filter((o) => (filter === 'all' ? true : filter === 'active' ? active(o) : !active(o)));
  return (
    <main id="main" class="container page narrow">
      <h1>My orders</h1>
      <div class="tabs" role="tablist">
        {(['all', 'active', 'past'] as const).map((f) => (
          <button
            key={f}
            type="button"
            role="tab"
            aria-selected={filter === f}
            class={filter === f ? 'on' : ''}
            onClick={() => setFilter(f)}
          >
            {f === 'all' ? 'All' : f === 'active' ? 'Active' : 'Past'}
          </button>
        ))}
      </div>
      {err && <Notice kind="error">{err}</Notice>}
      {unpaid.length > 0 && filter !== 'past' && (
        <section class="stack" aria-labelledby="unpaid-h">
          <h2 id="unpaid-h">Awaiting payment</h2>
          <p class="muted small">Not sent to the restaurant yet. Complete the payment to place the order.</p>
          {unpaid.map((o) => (
            <Link key={o.id} href={`/orders/${o.id}?pay=1`} class="order-card">
              <div class="order-card-top">
                <div>
                  <strong>{o.restaurant?.name}</strong>
                  <small class="muted">
                    {shortId(o.id)} · {dateTime(o.timestamps.created_at)}
                  </small>
                </div>
                <StatusBadge status={o.status} />
              </div>
              <p class="muted truncate">
                {o.items
                  .filter((i) => !isFee(i.name))
                  .map((i) => `${i.quantity} × ${i.name}`)
                  .join(', ')}
              </p>
              <div class="order-card-foot">
                <strong>{rupees(o.total)}</strong>
                <span class={o.payment_status === 'FAILED' ? 'bad small' : 'warn small'}>
                  {o.payment_status === 'FAILED' ? 'Payment failed · retry' : 'Complete payment'}
                </span>
              </div>
            </Link>
          ))}
          {orders && orders.length > 0 && <h2>Orders</h2>}
        </section>
      )}
      {!orders && !err && (
        <div class="stack">
          <Skeleton h={110} r={16} />
          <Skeleton h={110} r={16} />
        </div>
      )}
      {orders && shown.length === 0 && !(unpaid.length > 0 && filter !== 'past') && (
        <Empty
          title={filter === 'active' ? 'No active orders' : 'No orders yet'}
          text="Hungry? Your next favourite meal is a few taps away."
          action={
            <Link href="/search" class="btn btn-primary">
              Order food
            </Link>
          }
        />
      )}
      <div class="stack">
        {shown.map((o) => (
          <Link key={o.id} href={`/orders/${o.id}`} class="order-card">
            <div class="order-card-top">
              <div>
                <strong>{o.restaurant?.name}</strong>
                <small class="muted">
                  {shortId(o.id)} · {dateTime(o.timestamps.created_at)}
                </small>
              </div>
              <StatusBadge status={o.status} />
            </div>
            <p class="muted truncate">
              {o.items
                .filter((i) => !isFee(i.name))
                .map((i) => `${i.quantity} × ${i.name}`)
                .join(', ')}
            </p>
            <div class="order-card-foot">
              <strong>{rupees(o.total)}</strong>
              <span
                class={
                  o.payment_status === 'SUCCEEDED'
                    ? 'ok small'
                    : o.payment_status === 'FAILED'
                      ? 'bad small'
                      : 'warn small'
                }
              >
                {o.payment_status === 'SUCCEEDED'
                  ? 'Paid'
                  : o.payment_status === 'FAILED'
                    ? 'Payment failed'
                    : o.status === 'CANCELLED'
                      ? 'Not paid'
                      : 'Payment pending'}
              </span>
              {active(o) && <span class="live-dot">Live</span>}
            </div>
          </Link>
        ))}
      </div>
    </main>
  );
}

// ------------------------------------------------------------------ detail

const STEPS: { status: OrderStatus; label: string; ts: keyof Order['timestamps']; text: string }[] = [
  { status: 'PLACED', label: 'Order placed', ts: 'created_at', text: 'We’ve sent your order to the restaurant' },
  { status: 'ACCEPTED', label: 'Preparing', ts: 'accepted_at', text: 'The kitchen is cooking your food' },
  { status: 'READY', label: 'Ready for pickup', ts: 'ready_at', text: 'Packed and waiting for your rider' },
  { status: 'PICKED_UP', label: 'On the way', ts: 'picked_up_at', text: 'Your rider is heading to you' },
  { status: 'DELIVERED', label: 'Delivered', ts: 'delivered_at', text: 'Enjoy your meal!' },
];
const RANK: Record<string, number> = { PLACED: 0, ACCEPTED: 1, READY: 2, PICKED_UP: 3, DELIVERED: 4 };

function Timeline({ o }: { o: Order }) {
  const cur = RANK[o.status] ?? -1;
  return (
    <ol class="timeline">
      {STEPS.map((s, i) => {
        const done = o.status !== 'CANCELLED' ? i <= cur : !!o.timestamps[s.ts];
        return (
          <li key={s.status} class={`${done ? 'done' : ''} ${i === cur && o.status !== 'DELIVERED' ? 'current' : ''}`}>
            <span class="tl-dot" aria-hidden="true" />
            <div>
              <strong>{s.label}</strong>
              <small class="muted">
                {o.timestamps[s.ts]
                  ? clock(o.timestamps[s.ts])
                  : i === cur + 1 && o.status !== 'CANCELLED'
                    ? s.text
                    : ''}
              </small>
            </div>
          </li>
        );
      })}
      {o.status === 'CANCELLED' && (
        <li class="done cancelled">
          <span class="tl-dot" aria-hidden="true" />
          <div>
            <strong>Cancelled</strong>
            <small class="muted">
              {clock(o.timestamps.cancelled_at)}
              {o.cancel_reason ? ` · ${o.cancel_reason}` : ''}
            </small>
          </div>
        </li>
      )}
    </ol>
  );
}

type Live = { connected: boolean; rider: (LatLng & { at?: string }) | null; eta: Eta | null };

/** Live order stream (SSE). Re-fetches the order on every lifecycle event. */
function useTracking(orderId: string, onChange: () => void, enabled: boolean): Live {
  const [live, setLive] = useState<Live>({ connected: false, rider: null, eta: null });
  const cb = useRef(onChange);
  cb.current = onChange;
  useEffect(() => {
    const token = session.get()?.token;
    if (!enabled || !token || typeof EventSource === 'undefined') return;
    let es: EventSource | null = null;
    let retry: ReturnType<typeof setTimeout> | undefined;
    let stopped = false;
    const open = () => {
      es = new EventSource(apiUrl(`/api/orders/${orderId}/track?access_token=${encodeURIComponent(token)}`));
      es.onopen = () => setLive((l) => ({ ...l, connected: true }));
      es.addEventListener('snapshot', (e) => {
        const d = JSON.parse((e as MessageEvent).data) as {
          rider_location: (LatLng & { recorded_at: string }) | null;
          eta: Eta;
        };
        setLive({
          connected: true,
          rider: d.rider_location
            ? { lat: d.rider_location.lat, lng: d.rider_location.lng, at: d.rider_location.recorded_at }
            : null,
          eta: d.eta,
        });
        cb.current();
      });
      es.addEventListener('location', (e) => {
        const d = JSON.parse((e as MessageEvent).data) as LatLng & { recorded_at: string };
        setLive((l) => ({ ...l, rider: { lat: d.lat, lng: d.lng, at: d.recorded_at } }));
      });
      es.addEventListener('eta', (e) => setLive((l) => ({ ...l, eta: JSON.parse((e as MessageEvent).data) as Eta })));
      for (const ev of ['status', 'payment', 'dispatch', 'rider_assigned', 'delivered'])
        es.addEventListener(ev, () => cb.current());
      es.addEventListener('end', () => {
        stopped = true;
        es?.close();
        setLive((l) => ({ ...l, connected: false }));
        cb.current();
      });
      es.onerror = () => {
        setLive((l) => ({ ...l, connected: false }));
        // EventSource retries by itself; if it gave up (CLOSED), reopen after a pause.
        if (es?.readyState === EventSource.CLOSED && !stopped) retry = setTimeout(open, 3000);
      };
    };
    open();
    return () => {
      stopped = true;
      clearTimeout(retry);
      es?.close();
    };
  }, [orderId, enabled]);
  return live;
}

type Payable = Pick<Order, 'id' | 'total' | 'restaurant' | 'payment_status'>;

function PaymentPanel({ order, onPaid }: { order: Payable; onPaid: () => void }) {
  const [config, setConfig] = useState<PaymentConfig | null>(null);
  const [busy, setBusy] = useState<false | 'card' | 'sim'>(false);
  const [state, setState] = useState<{ kind: 'info' | 'warn' | 'error' | 'ok'; text: string } | null>(null);
  useEffect(() => {
    paymentConfig()
      .then(setConfig)
      .catch(() =>
        setConfig({ provider: 'razorpay', enabled: false, mode: 'test', key_id: null, reason: 'UNREACHABLE' }),
      );
  }, []);
  const lock = useRef(false);
  const pay = async () => {
    if (lock.current) return;
    lock.current = true;
    setBusy('card');
    setState(null);
    try {
      const r = await payWithRazorpay(order.id, `Order ${shortId(order.id)} · ${order.restaurant.name}`);
      if (r.kind === 'paid') {
        setState({ kind: 'ok', text: 'Payment confirmed. Placing your order…' });
        onPaid();
      } else if (r.kind === 'confirming') {
        setState({
          kind: 'info',
          text: 'Razorpay accepted your payment. We are confirming it; this page updates by itself in a moment.',
        });
        onPaid();
      } else if (r.kind === 'cancelled')
        setState({ kind: 'warn', text: 'Payment cancelled. No money was taken. You can try again.' });
      else setState({ kind: 'error', text: `Payment failed: ${r.reason}. No money was taken. You can try again.` });
    } catch (e) {
      if (e instanceof ApiError && e.code === 'ALREADY_PAID') onPaid();
      setState({ kind: 'error', text: errorText(e) });
    } finally {
      lock.current = false;
      setBusy(false);
    }
  };
  const simulate = async () => {
    if (lock.current) return;
    lock.current = true;
    setBusy('sim');
    setState(null);
    try {
      await simulatePayment(order.id);
      setState({ kind: 'ok', text: 'Test payment recorded through the signed payment webhook.' });
      onPaid();
    } catch (e) {
      setState({ kind: 'error', text: errorText(e) });
    } finally {
      lock.current = false;
      setBusy(false);
    }
  };
  return (
    <section class="panel pay-panel" aria-labelledby="pay-h">
      <h2 id="pay-h">Payment pending</h2>
      <p class="muted">Pay {rupees(order.total)} securely to place your order.</p>
      {order.payment_status === 'FAILED' && !state && (
        <Notice kind="error">Your last payment attempt failed. No money was taken. You can try again.</Notice>
      )}
      {state && <Notice kind={state.kind}>{state.text}</Notice>}
      {!config ? (
        <Spinner />
      ) : config.enabled ? (
        <>
          <button type="button" class="btn btn-primary btn-lg btn-block" onClick={pay} disabled={!!busy}>
            {busy === 'card'
              ? 'Opening secure checkout…'
              : `${order.payment_status === 'FAILED' || state?.kind === 'warn' || state?.kind === 'error' ? 'Retry payment' : 'Pay'} ${rupees(order.total)} with Razorpay`}
          </button>
          <p class="small muted center">
            {config.mode === 'test'
              ? 'Razorpay TEST MODE: use Razorpay test cards or UPI (success@razorpay). No real money moves.'
              : 'Secure payment by Razorpay'}
          </p>
        </>
      ) : (
        <Notice kind="info">
          {config.reason === 'LIVE_KEYS_REFUSED'
            ? 'Card and UPI payments are unavailable: this server accepts Razorpay test keys only.'
            : 'Card and UPI payments are not configured on this server yet. Please try again later.'}
        </Notice>
      )}
      {session.get()?.user?.role === 'admin' && (
        <div class="sim-pay">
          <button type="button" class="btn btn-outline btn-block" onClick={simulate} disabled={!!busy}>
            {busy === 'sim' ? 'Processing…' : 'Simulated test payment (evaluation mode)'}
          </button>
          <p class="small muted">
            Admin only: sends a signed test webhook to the backend. No money moves. Available only while the server runs
            in evaluation mode.
          </p>
        </div>
      )}
    </section>
  );
}

/**
 * An unpaid checkout. It is not an order yet: no restaurant, rider or order
 * timeline exists until the payment is confirmed on the server.
 */
function PendingCheckout({ view, onChange }: { view: CheckoutView; onChange: () => Promise<void> }) {
  const { order, details, checkout } = view;
  const [cancelOpen, setCancelOpen] = useState(false);
  const [cancelBusy, setCancelBusy] = useState(false);
  const cancelled = checkout.status === 'CANCELLED';
  const restName = details.restaurant?.name ?? order.restaurant.name;
  const pricing = details.pricing;

  // A delayed confirmation (webhook) or a payment finished in another tab: check now and then.
  useEffect(() => {
    if (cancelled) return;
    const t = setInterval(() => {
      if (document.visibilityState === 'visible') void onChange();
    }, 5000);
    return () => clearInterval(t);
  }, [cancelled, order.id]);

  const cancel = async () => {
    setCancelBusy(true);
    try {
      await api('POST', `/api/checkout/sessions/${order.id}/cancel`, {});
      setCancelOpen(false);
      toast('Checkout cancelled. You were not charged.', 'ok');
    } catch (e) {
      toast(errorText(e), 'error');
    } finally {
      setCancelBusy(false);
      await onChange();
    }
  };

  return (
    <main id="main" class="container page">
      <nav class="crumbs" aria-label="Breadcrumb">
        <Link href="/orders">My orders</Link> / <span>{shortId(order.id)}</span>
      </nav>
      <div class="od-head">
        <div>
          <h1>{cancelled ? 'Checkout cancelled' : 'Complete your payment'}</h1>
          <p class="muted">
            {restName} · {shortId(order.id)} · checkout started {timeAgo(order.timestamps.created_at)}
          </p>
        </div>
        <div class="od-eta">
          <StatusBadge status={order.status} />
        </div>
      </div>

      <div class="od-grid">
        <div class="stack">
          {cancelled ? (
            <>
              <Notice kind="info">
                This checkout was cancelled before payment, so no order was sent to {restName}.
              </Notice>
              {checkout.refund_required && (
                <Notice kind="warn">
                  A payment arrived after you cancelled. It was not used for an order and is flagged for a refund by our
                  support team.
                </Notice>
              )}
            </>
          ) : (
            <>
              <div class="pending-note" role="status">
                <span class="pending-ico" aria-hidden="true">
                  ⏳
                </span>
                <p>
                  <strong>Awaiting payment.</strong> Your order has not been sent to {restName} yet. The restaurant
                  receives it as soon as your payment is confirmed, and live tracking starts then.
                </p>
              </div>
              <PaymentPanel order={order} onPaid={() => void onChange()} />
            </>
          )}
        </div>

        <aside class="stack">
          <section class="panel">
            <div class="panel-head">
              <h2>Order summary</h2>
              {details.restaurant?.slug && <Link href={`/restaurant/${details.restaurant.slug}`}>Menu</Link>}
            </div>
            <ul class="od-items">
              {(pricing?.lines ?? []).map((l, i) => (
                <li key={i}>
                  {l.is_veg !== null && <VegMark veg={!!l.is_veg} />}
                  <span>
                    {l.quantity} × {l.label}
                  </span>
                  <span>{rupees(l.line_total)}</span>
                </li>
              ))}
            </ul>
            {pricing && (
              <div class="bill">
                <div class="bill-row">
                  <span>Item total</span>
                  <span>{rupees(pricing.subtotal)}</span>
                </div>
                <div class="bill-row">
                  <span>Delivery fee</span>
                  <span>{rupees(pricing.delivery_fee)}</span>
                </div>
                {pricing.discount > 0 && (
                  <div class="bill-row ok">
                    <span>Discount{pricing.coupon ? ` (${pricing.coupon})` : ''}</span>
                    <span>− {rupees(pricing.discount)}</span>
                  </div>
                )}
                <div class="bill-row">
                  <span>GST</span>
                  <span>{rupees(pricing.tax)}</span>
                </div>
                <div class="bill-row bill-total">
                  <span>{cancelled ? 'Total' : 'To pay'}</span>
                  <span>{rupees(order.total)}</span>
                </div>
              </div>
            )}
            <p class="small">
              Payment:{' '}
              <strong class={order.payment_status === 'FAILED' ? 'bad' : 'warn'}>
                {cancelled ? 'Not paid' : order.payment_status === 'FAILED' ? 'Last attempt failed' : 'Pending'}
              </strong>
            </p>
          </section>
          <section class="panel">
            <h2>Delivery details</h2>
            <p>
              <strong>{details.contact.label ?? 'Address'}</strong>
              <br />
              <span class="muted">
                {order.delivery.address ?? `${order.delivery.lat.toFixed(4)}, ${order.delivery.lng.toFixed(4)}`}
              </span>
            </p>
            <p class="muted small">
              {details.contact.name}
              {details.contact.phone ? ` · ${details.contact.phone}` : ''}
            </p>
            {order.notes && <p class="small">Note: {order.notes}</p>}
          </section>
          {!cancelled && (
            <button type="button" class="btn btn-ghost btn-danger" onClick={() => setCancelOpen(true)}>
              Cancel checkout
            </button>
          )}
        </aside>
      </div>

      <Modal open={cancelOpen} onClose={() => setCancelOpen(false)} title="Cancel checkout">
        <div class="confirm">
          <h3>Cancel this checkout?</h3>
          <p class="muted">You have not been charged, and nothing was sent to {restName}.</p>
          <div class="row-end">
            <button type="button" class="btn btn-ghost" onClick={() => setCancelOpen(false)}>
              Keep it
            </button>
            <button type="button" class="btn btn-primary" onClick={() => void cancel()} disabled={cancelBusy}>
              {cancelBusy ? 'Cancelling…' : 'Cancel checkout'}
            </button>
          </div>
        </div>
      </Modal>
    </main>
  );
}

function SupportBox({ orderId }: { orderId: string }) {
  const [q, setQ] = useState('');
  const [busy, setBusy] = useState(false);
  const [thread, setThread] = useState<{ q: string; a: string }[]>([]);
  const ask = async (question: string) => {
    if (!question.trim()) return;
    setBusy(true);
    try {
      const r = await api<{ answer: string }>('POST', '/api/support/ask', {
        question: question.trim(),
        order_id: orderId,
      });
      setThread((t) => [...t, { q: question.trim(), a: r.answer || 'Sorry, I could not answer that right now.' }]);
      setQ('');
    } catch (e) {
      setThread((t) => [...t, { q: question.trim(), a: errorText(e) }]);
    } finally {
      setBusy(false);
    }
  };
  return (
    <section class="panel">
      <h2>Need help?</h2>
      <p class="muted small">Our assistant answers from your live order data.</p>
      <div class="chips">
        {['Where is my order?', 'Why is my order delayed?', 'When will it arrive?'].map((s) => (
          <button key={s} type="button" class="chip" disabled={busy} onClick={() => void ask(s)}>
            {s}
          </button>
        ))}
      </div>
      {thread.map((t, i) => (
        <div key={i} class="chat">
          <p class="chat-q">{t.q}</p>
          <p class="chat-a">{t.a}</p>
        </div>
      ))}
      <form
        class="coupon-row"
        onSubmit={(e) => {
          e.preventDefault();
          void ask(q);
        }}
      >
        <input
          placeholder="Ask about this order"
          aria-label="Ask about this order"
          value={q}
          maxLength={1000}
          onInput={(e) => setQ((e.target as HTMLInputElement).value)}
        />
        <button class="btn btn-outline btn-sm" disabled={busy || !q.trim()}>
          {busy ? '…' : 'Ask'}
        </button>
      </form>
    </section>
  );
}

export function OrderDetailPage({ id }: { id: string }) {
  useTitle(`Order ${shortId(id)}`);
  const r = useRoute();
  const data = useStore(catalog).data;
  const [order, setOrder] = useState<Order | null>(null);
  const [pending, setPending] = useState<CheckoutView | null>(null);
  const [details, setDetails] = useState<OrderDetails | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [cancelOpen, setCancelOpen] = useState(false);
  const [cancelReason, setCancelReason] = useState('Changed my mind');
  const [cancelBusy, setCancelBusy] = useState(false);

  const knownOrder = useRef(false);
  const loadOrder = async () => {
    // Until the id is known to be an order, ask for the order alone (it may still be a checkout).
    const [o, d] = knownOrder.current
      ? await Promise.all([
          api<Order>('GET', `/api/orders/${id}`),
          api<OrderDetails>('GET', `/api/orders/${id}/details`).catch(() => null),
        ])
      : await api<Order>('GET', `/api/orders/${id}`).then(async (x) => {
          knownOrder.current = true;
          return [x, await api<OrderDetails>('GET', `/api/orders/${id}/details`).catch(() => null)] as const;
        });
    setPending(null);
    setOrder(o);
    if (d) setDetails(d);
  };
  // Known to be an unpaid checkout (fresh from checkout, or already shown as one): ask for it first.
  const checkoutFirst = useRef(r.query.get('pay') === '1');
  const loadCheckout = async () => {
    const v = await api<CheckoutView>('GET', `/api/checkout/sessions/${id}`);
    if (v.checkout.status === 'PLACED') return loadOrder(); // paid: it is an order now
    checkoutFirst.current = true;
    setPending(v);
  };
  const refresh = async () => {
    const notFound = (e: unknown) => e instanceof ApiError && e.status === 404;
    try {
      if (checkoutFirst.current) {
        try {
          return await loadCheckout();
        } catch (e) {
          if (!notFound(e)) throw e;
          checkoutFirst.current = false;
          return await loadOrder(); // an ordinary order (no checkout record)
        }
      }
      try {
        await loadOrder();
      } catch (e) {
        if (!notFound(e)) throw e;
        await loadCheckout(); // no order yet: a checkout awaiting payment (payment-first)
      }
    } catch (e) {
      setErr(errorText(e));
    }
  };
  useEffect(() => {
    void refresh();
  }, [id]);
  const terminal = order?.status === 'DELIVERED' || order?.status === 'CANCELLED';
  const live = useTracking(id, () => void refresh(), !!order && !terminal);

  // Fallback polling while the live stream is down.
  useEffect(() => {
    if (!order || terminal || live.connected) return;
    const t = setInterval(() => void refresh(), 8000);
    return () => clearInterval(t);
  }, [order?.status, terminal, live.connected]);

  if (err)
    return (
      <main id="main" class="container page">
        <Empty
          title="Order not available"
          text={err}
          action={
            <Link href="/orders" class="btn btn-primary">
              My orders
            </Link>
          }
        />
      </main>
    );
  if (pending) return <PendingCheckout view={pending} onChange={refresh} />;
  if (!order)
    return (
      <main id="main" class="container page" aria-busy="true">
        <Skeleton h={30} w="40%" />
        <div style={{ height: '16px' }} />
        <Skeleton h={300} r={18} />
      </main>
    );

  const needsPayment = order.payment_status !== 'SUCCEEDED' && order.status === 'PLACED';
  const rest = details?.restaurant ?? {
    lat: order.restaurant.lat,
    lng: order.restaurant.lng,
    name: order.restaurant.name,
    slug: null,
    image: null,
  };
  const dr = details?.rider;
  const riderPos =
    live.rider ??
    (dr && typeof dr.lat === 'number' && typeof dr.lng === 'number' ? { lat: dr.lat, lng: dr.lng } : null);
  const etaSec = live.eta?.eta_seconds;
  const etaMin = typeof etaSec === 'number' ? Math.max(1, Math.round(etaSec / 60)) : null;
  const pricing = details?.pricing;
  const items = pricing
    ? pricing.lines
    : order.items
        .filter((i) => !isFee(i.name))
        .map((i) => ({
          label: i.name,
          quantity: i.quantity,
          line_total: i.unit_price * i.quantity,
          is_veg: null as boolean | null,
        }));

  const reorder = async () => {
    if (!pricing || !details?.restaurant) return toast('This order cannot be repeated automatically', 'error');
    await loadCatalog();
    const c = catalog.get().data;
    const rr = c?.restaurants.find((x) => x.id === details.restaurant!.id);
    if (!c || !rr) return toast('This restaurant is no longer available', 'error');
    let added = 0;
    let first = true;
    for (const l of pricing.lines) {
      const item = c.items.find((i) => i.id === l.menu_item_id);
      if (!item || !item.is_available) continue;
      if (first && cart.get().lines.length) clearCart();
      first = false;
      addToCart(rr, item, l.options, l.quantity, true);
      added++;
    }
    if (!added) return toast('None of these items are available right now', 'error');
    toast(
      added < pricing.lines.length ? 'Some items are unavailable and were skipped' : 'Items added to your cart',
      added < pricing.lines.length ? 'info' : 'ok',
    );
    navigate('/cart');
  };

  const cancel = async () => {
    setCancelBusy(true);
    try {
      await api('POST', `/api/orders/${id}/status`, { status: 'CANCELLED', reason: cancelReason });
      setCancelOpen(false);
      toast('Your order has been cancelled', 'ok');
      await refresh();
    } catch (e) {
      toast(errorText(e), 'error');
    } finally {
      setCancelBusy(false);
    }
  };

  return (
    <main id="main" class="container page">
      <nav class="crumbs" aria-label="Breadcrumb">
        <Link href="/orders">My orders</Link> / <span>{shortId(order.id)}</span>
      </nav>
      <div class="od-head">
        <div>
          <h1>
            {order.status === 'DELIVERED'
              ? 'Delivered!'
              : order.status === 'CANCELLED'
                ? 'Order cancelled'
                : needsPayment
                  ? 'Complete your payment'
                  : order.status === 'PLACED'
                    ? 'Your order is placed!'
                    : statusLabel(order.status)}
          </h1>
          <p class="muted">
            {rest.name} · {shortId(order.id)} ·{' '}
            {needsPayment
              ? `created ${timeAgo(order.timestamps.created_at)}`
              : `placed ${timeAgo(order.timestamps.paid_at ?? order.timestamps.created_at)}`}
          </p>
        </div>
        <div class="od-eta">
          {!terminal && !needsPayment && etaMin !== null && (
            <div class="eta-pill" aria-live="polite">
              <strong>{etaMin} min</strong>
              <span>estimated arrival{live.eta?.eta_at ? ` · ${clock(live.eta.eta_at)}` : ''}</span>
            </div>
          )}
          <StatusBadge status={needsPayment ? 'AWAITING_PAYMENT' : order.status} />
        </div>
      </div>
      {r.query.get('pay') === '1' && !needsPayment && order.status === 'PLACED' && (
        <Notice kind="ok">Payment confirmed. {rest.name} has received your order.</Notice>
      )}
      {needsPayment && (
        <div class="pending-note" role="status">
          <span class="pending-ico" aria-hidden="true">
            ⏳
          </span>
          <p>
            <strong>Awaiting payment.</strong> {rest.name} receives this order as soon as your payment is confirmed.
          </p>
        </div>
      )}

      <div class="od-grid">
        <div class="stack">
          {needsPayment && <PaymentPanel order={order} onPaid={() => void refresh()} />}
          {!needsPayment && order.status !== 'CANCELLED' && (
            <section class="panel map-panel">
              <DeliveryMap
                pins={[
                  { ...rest, kind: 'restaurant', label: rest.name },
                  { lat: order.delivery.lat, lng: order.delivery.lng, kind: 'home', label: 'You' },
                  riderPos && order.status !== 'DELIVERED'
                    ? { ...riderPos, kind: 'rider', label: order.rider?.name ?? 'Rider' }
                    : null,
                ]}
              />
              <div class="map-foot">
                <span class={`live-dot ${live.connected ? '' : 'off'}`}>
                  {terminal ? 'Tracking ended' : live.connected ? 'Live' : 'Reconnecting…'}
                </span>
                {live.eta?.disclaimer && <small class="muted">{live.eta.disclaimer}</small>}
              </div>
            </section>
          )}
          {order.rider && order.status !== 'CANCELLED' && (
            <section class="panel rider-card">
              <span class="avatar avatar-lg" aria-hidden="true">
                🛵
              </span>
              <div>
                <strong>{order.rider.name}</strong>
                <small class="muted">
                  {order.status === 'DELIVERED'
                    ? 'delivered your order'
                    : order.status === 'PICKED_UP'
                      ? 'is on the way with your order'
                      : 'is heading to the restaurant'}
                </small>
                {live.rider?.at && order.status !== 'DELIVERED' && (
                  <small class="muted">Location updated {timeAgo(live.rider.at)}</small>
                )}
              </div>
            </section>
          )}
          {!order.rider && !terminal && !needsPayment && (
            <Notice kind="info">
              {order.dispatch_status === 'UNASSIGNED' || order.dispatch_status === 'OFFERED'
                ? 'Finding a delivery partner near the restaurant…'
                : 'A delivery partner will be assigned when your food is nearly ready.'}
            </Notice>
          )}
          {!needsPayment && (
            <section class="panel">
              <h2>Order status</h2>
              <Timeline o={order} />
            </section>
          )}
          {order.status !== 'CANCELLED' && <SupportBox orderId={order.id} />}
        </div>

        <aside class="stack">
          <section class="panel">
            <div class="panel-head">
              <h2>Order summary</h2>
              {details?.restaurant?.slug && <Link href={`/restaurant/${details.restaurant.slug}`}>Menu</Link>}
            </div>
            {details?.restaurant?.image && data && (
              <Photo photo={details.restaurant.image} w={360} h={120} alt="" class="od-img" />
            )}
            <ul class="od-items">
              {items.map((l, i) => (
                <li key={i}>
                  {l.is_veg !== null && <VegMark veg={!!l.is_veg} />}
                  <span>
                    {l.quantity} × {l.label}
                  </span>
                  <span>{rupees(l.line_total)}</span>
                </li>
              ))}
            </ul>
            {pricing ? (
              <div class="bill">
                <div class="bill-row">
                  <span>Item total</span>
                  <span>{rupees(pricing.subtotal)}</span>
                </div>
                <div class="bill-row">
                  <span>Delivery fee</span>
                  <span>{rupees(pricing.delivery_fee)}</span>
                </div>
                {pricing.discount > 0 && (
                  <div class="bill-row ok">
                    <span>Discount{pricing.coupon ? ` (${pricing.coupon})` : ''}</span>
                    <span>− {rupees(pricing.discount)}</span>
                  </div>
                )}
                <div class="bill-row">
                  <span>GST</span>
                  <span>{rupees(pricing.tax)}</span>
                </div>
                <div class="bill-row bill-total">
                  <span>{order.payment_status === 'SUCCEEDED' ? 'Paid' : 'To pay'}</span>
                  <span>{rupees(order.total)}</span>
                </div>
              </div>
            ) : (
              <div class="bill-row bill-total">
                <span>Total</span>
                <span>{rupees(order.total)}</span>
              </div>
            )}
            <p class="small">
              Payment:{' '}
              <strong
                class={order.payment_status === 'SUCCEEDED' ? 'ok' : order.payment_status === 'FAILED' ? 'bad' : 'warn'}
              >
                {order.payment_status === 'SUCCEEDED'
                  ? `Paid${order.timestamps.paid_at ? ` at ${clock(order.timestamps.paid_at)}` : ''}`
                  : order.payment_status === 'FAILED'
                    ? 'Failed'
                    : 'Pending'}
              </strong>
            </p>
            {order.status === 'CANCELLED' && order.payment_status === 'SUCCEEDED' && (
              <Notice kind="info">
                This order was paid and then cancelled. Refunds are processed by our support team (demo: not automated).
              </Notice>
            )}
          </section>
          <section class="panel">
            <h2>Delivery details</h2>
            <p>
              <strong>{details?.contact.label ?? 'Address'}</strong>
              <br />
              <span class="muted">
                {order.delivery.address ?? `${order.delivery.lat.toFixed(4)}, ${order.delivery.lng.toFixed(4)}`}
              </span>
            </p>
            {details?.contact && (
              <p class="muted small">
                {details.contact.name}
                {details.contact.phone ? ` · ${details.contact.phone}` : ''}
              </p>
            )}
            {order.notes && <p class="small">Note: {order.notes}</p>}
          </section>
          <div class="stack">
            {order.status === 'PLACED' && (
              <button type="button" class="btn btn-ghost btn-danger" onClick={() => setCancelOpen(true)}>
                Cancel order
              </button>
            )}
            {terminal && pricing && (
              <button type="button" class="btn btn-primary" onClick={() => void reorder()}>
                Reorder
              </button>
            )}
          </div>
          {order.status !== 'PLACED' && !terminal && (
            <p class="small muted">
              Orders can be cancelled until the restaurant accepts them. For help, ask our assistant.
            </p>
          )}
        </aside>
      </div>

      <Modal open={cancelOpen} onClose={() => setCancelOpen(false)} title="Cancel order">
        <div class="confirm">
          <h3>Cancel this order?</h3>
          <p class="muted">You can cancel until the restaurant starts preparing your food.</p>
          <label class="field">
            <span class="field-label">Reason</span>
            <select value={cancelReason} onChange={(e) => setCancelReason((e.target as HTMLSelectElement).value)}>
              <option>Changed my mind</option>
              <option>Ordered by mistake</option>
              <option>Delivery is taking too long</option>
              <option>Wrong address</option>
            </select>
          </label>
          {order.payment_status === 'SUCCEEDED' && (
            <Notice kind="info">
              This order is paid. Refunds are handled by support (not automated in this demo).
            </Notice>
          )}
          <div class="row-end">
            <button type="button" class="btn btn-ghost" onClick={() => setCancelOpen(false)}>
              Keep order
            </button>
            <button type="button" class="btn btn-primary" onClick={() => void cancel()} disabled={cancelBusy}>
              {cancelBusy ? 'Cancelling…' : 'Cancel order'}
            </button>
          </div>
        </div>
      </Modal>
    </main>
  );
}

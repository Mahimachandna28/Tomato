import { useEffect, useState } from 'preact/hooks';
import { Empty, Link, Notice, Spinner, StatusBadge, useInterval, useTitle } from '../components/ui';
import { api, errorText } from '../lib/api';
import { dateTime, rupees, shortId, timeAgo } from '../lib/format';
import { toast } from '../lib/toast';
import type { Order } from '../lib/types';

interface Overview {
  users: Record<string, number>;
  orders: Record<string, number>;
  revenue: { total: number; paid_orders: number; last_24h: number; avg_order_value: number };
  payments: { status: string; n: number; amount: number }[];
  card_payments: { mode: string; status: string; n: number }[];
  riders: { total: number; online: number; active_deliveries: number | null };
  delivery: { delivered: number; avg_minutes: number | null; on_time_rate: number | null; sla_minutes: number };
}
type Row = Record<string, unknown>;
type Tab = 'overview' | 'orders' | 'payments' | 'customers' | 'riders' | 'restaurants';

const num = (v: unknown) => (typeof v === 'number' ? v : Number(v ?? 0));
const ms = (v: unknown) =>
  v === null || v === undefined ? null : new Date(typeof v === 'number' ? v : String(v)).toISOString();

function Table({
  head,
  rows,
  empty = 'Nothing here yet',
}: {
  head: string[];
  rows: preact.ComponentChildren[][];
  empty?: string;
}) {
  if (!rows.length) return <Empty title={empty} />;
  return (
    <div class="table-wrap">
      <table class="table">
        <thead>
          <tr>
            {head.map((h) => (
              <th key={h}>{h}</th>
            ))}
          </tr>
        </thead>
        <tbody>
          {rows.map((r, i) => (
            <tr key={i}>
              {r.map((c, j) => (
                <td key={j}>{c}</td>
              ))}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

export function AdminPage() {
  useTitle('Admin');
  const [tab, setTab] = useState<Tab>('overview');
  const [ov, setOv] = useState<Overview | null>(null);
  const [orders, setOrders] = useState<Order[] | null>(null);
  const [statusFilter, setStatusFilter] = useState('');
  const [list, setList] = useState<Row[] | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [cancelBusy, setCancelBusy] = useState<string | null>(null);

  const loadOverview = async () => setOv(await api<Overview>('GET', '/api/admin/overview'));
  const loadOrders = async () =>
    setOrders(
      (await api<{ orders: Order[] }>('GET', `/api/orders?limit=100${statusFilter ? `&status=${statusFilter}` : ''}`))
        .orders,
    );
  const loadList = async (t: Tab) => {
    if (t === 'overview' || t === 'orders') return;
    setList(null);
    const r = await api<Record<string, Row[]>>('GET', `/api/admin/${t}?limit=100`);
    setList(r[t] ?? []);
  };

  useInterval(
    async () => {
      try {
        await Promise.all([loadOverview(), tab === 'orders' || tab === 'overview' ? loadOrders() : Promise.resolve()]);
        setErr(null);
      } catch (e) {
        setErr(errorText(e));
      }
    },
    10_000,
    [tab, statusFilter],
  );
  useEffect(() => {
    loadList(tab).catch((e) => setErr(errorText(e)));
  }, [tab]);

  const toggleRestaurant = async (id: string, open: boolean) => {
    try {
      await api('POST', `/api/admin/restaurants/${id}`, { is_open: open });
      toast(open ? 'Restaurant opened' : 'Restaurant closed', 'ok');
      await loadList('restaurants');
    } catch (e) {
      toast(errorText(e), 'error');
    }
  };
  const cancelOrder = async (o: Order) => {
    if (!confirm(`Cancel order ${shortId(o.id)}? This cannot be undone.`)) return;
    setCancelBusy(o.id);
    try {
      await api('POST', `/api/orders/${o.id}/status`, { status: 'CANCELLED', reason: 'Cancelled by operations' });
      toast('Order cancelled', 'ok');
      await loadOrders();
    } catch (e) {
      toast(errorText(e), 'error');
    } finally {
      setCancelBusy(null);
    }
  };

  const activeOrders = (orders ?? []).filter((o) => o.status !== 'DELIVERED' && o.status !== 'CANCELLED');
  const stuck = activeOrders.filter(
    (o) =>
      o.payment_status === 'SUCCEEDED' &&
      !o.rider_id &&
      (o.status === 'READY' || o.status === 'ACCEPTED') &&
      Date.now() - new Date(o.timestamps.created_at ?? 0).getTime() > 20 * 60_000,
  );
  const totalOrders = Object.values(ov?.orders ?? {}).reduce((a, b) => a + b, 0);

  return (
    <main id="main" class="container page dash">
      <div class="dash-head">
        <div>
          <h1>Operations</h1>
          <p class="muted">TOMATO admin dashboard · refreshes every 10 s</p>
        </div>
        <a class="btn btn-outline btn-sm" href="/docs" target="_blank" rel="noopener">
          API docs
        </a>
      </div>
      {err && <Notice kind="error">{err}</Notice>}

      <div class="tabs" role="tablist">
        {(['overview', 'orders', 'payments', 'customers', 'riders', 'restaurants'] as Tab[]).map((t) => (
          <button
            key={t}
            type="button"
            role="tab"
            aria-selected={tab === t}
            class={tab === t ? 'on' : ''}
            onClick={() => setTab(t)}
          >
            {t[0]!.toUpperCase() + t.slice(1)}
          </button>
        ))}
      </div>

      {tab === 'overview' &&
        (!ov ? (
          <Spinner />
        ) : (
          <>
            <div class="stats">
              <div class="stat">
                <span>Revenue (paid)</span>
                <strong>{rupees(ov.revenue.total)}</strong>
                <small class="muted">{rupees(ov.revenue.last_24h)} in last 24 h</small>
              </div>
              <div class="stat">
                <span>Orders</span>
                <strong>{totalOrders}</strong>
                <small class="muted">{activeOrders.length} active now</small>
              </div>
              <div class="stat">
                <span>Avg. order value</span>
                <strong>{rupees(Math.round(ov.revenue.avg_order_value))}</strong>
              </div>
              <div class="stat">
                <span>Riders online</span>
                <strong>
                  {ov.riders.online} / {ov.riders.total}
                </strong>
                <small class="muted">{ov.riders.active_deliveries ?? 0} deliveries in progress</small>
              </div>
              <div class="stat">
                <span>Avg. delivery time</span>
                <strong>{typeof ov.delivery.avg_minutes === 'number' ? `${ov.delivery.avg_minutes} min` : '—'}</strong>
                <small class="muted">
                  {typeof ov.delivery.on_time_rate === 'number'
                    ? `${ov.delivery.on_time_rate}% within ${ov.delivery.sla_minutes} min`
                    : `SLA ${ov.delivery.sla_minutes} min`}
                </small>
              </div>
              <div class="stat">
                <span>Users</span>
                <strong>{Object.values(ov.users).reduce((a, b) => a + b, 0)}</strong>
                <small class="muted">
                  {ov.users.customer ?? 0} customers · {ov.users.restaurant ?? 0} restaurants · {ov.users.rider ?? 0}{' '}
                  riders
                </small>
              </div>
            </div>
            {stuck.length > 0 && (
              <Notice kind="warn">{stuck.length} paid order(s) older than 20 minutes have no rider assigned.</Notice>
            )}
            <div class="dash-grid">
              <section class="panel">
                <h2>Orders by status</h2>
                <div class="bars">
                  {['PLACED', 'ACCEPTED', 'READY', 'PICKED_UP', 'DELIVERED', 'CANCELLED'].map((k) => (
                    <div key={k} class="bar-row">
                      <span>{k}</span>
                      <span class="bar">
                        <span
                          class={`bar-${k.toLowerCase()}`}
                          style={{ width: `${((ov.orders[k] ?? 0) / Math.max(1, totalOrders)) * 100}%` }}
                        />
                      </span>
                      <strong>{ov.orders[k] ?? 0}</strong>
                    </div>
                  ))}
                </div>
              </section>
              <section class="panel">
                <h2>Payments</h2>
                <div class="kv">
                  {ov.payments.map((p) => [
                    <span key={`${p.status}-l`}>{p.status}</span>,
                    <strong key={`${p.status}-v`}>
                      {p.n} · {rupees(p.amount)}
                    </strong>,
                  ])}
                </div>
                <h3>Razorpay attempts</h3>
                {ov.card_payments.length === 0 ? (
                  <p class="muted small">No card or UPI attempts yet</p>
                ) : (
                  <div class="kv">
                    {ov.card_payments.map((p) => [
                      <span key={`${p.mode}${p.status}-l`}>
                        {p.mode.toUpperCase()} · {p.status}
                      </span>,
                      <strong key={`${p.mode}${p.status}-v`}>{p.n}</strong>,
                    ])}
                  </div>
                )}
              </section>
            </div>
            <section class="panel">
              <div class="panel-head">
                <h2>Live orders</h2>
                <button type="button" class="link-btn" onClick={() => setTab('orders')}>
                  All orders →
                </button>
              </div>
              <Table
                head={['Order', 'Restaurant', 'Status', 'Payment', 'Rider', 'Age']}
                empty="No active orders"
                rows={activeOrders
                  .slice(0, 12)
                  .map((o) => [
                    shortId(o.id),
                    o.restaurant.name,
                    <StatusBadge status={o.status} />,
                    o.payment_status,
                    o.rider?.name ?? <span class="muted">{o.dispatch_status}</span>,
                    timeAgo(o.timestamps.created_at),
                  ])}
              />
            </section>
          </>
        ))}

      {tab === 'orders' && (
        <section class="panel">
          <div class="panel-head">
            <h2>Orders</h2>
            <select
              aria-label="Filter by status"
              value={statusFilter}
              onChange={(e) => setStatusFilter((e.target as HTMLSelectElement).value)}
            >
              <option value="">All statuses</option>
              {['PLACED', 'ACCEPTED', 'READY', 'PICKED_UP', 'DELIVERED', 'CANCELLED'].map((s) => (
                <option key={s}>{s}</option>
              ))}
            </select>
          </div>
          {!orders ? (
            <Spinner />
          ) : (
            <Table
              head={['Order', 'Placed', 'Restaurant', 'Total', 'Status', 'Payment', 'Dispatch / rider', '']}
              rows={orders.map((o) => [
                shortId(o.id),
                dateTime(o.timestamps.created_at),
                o.restaurant.name,
                rupees(o.total),
                <StatusBadge status={o.status} />,
                <span class={o.payment_status === 'SUCCEEDED' ? 'ok' : o.payment_status === 'FAILED' ? 'bad' : 'warn'}>
                  {o.payment_status}
                </span>,
                o.rider?.name ?? o.dispatch_status,
                o.status !== 'DELIVERED' && o.status !== 'CANCELLED' ? (
                  <button
                    type="button"
                    class="link-btn bad"
                    disabled={cancelBusy === o.id}
                    onClick={() => void cancelOrder(o)}
                  >
                    Cancel
                  </button>
                ) : (
                  ''
                ),
              ])}
            />
          )}
        </section>
      )}

      {tab === 'payments' && (
        <section class="panel">
          <h2>Payments</h2>
          {!list ? (
            <Spinner />
          ) : (
            <Table
              head={['Order', 'Restaurant', 'Amount', 'Status', 'Order status', 'Razorpay', 'When']}
              rows={list.map((p) => [
                shortId(String(p.order_id)),
                String(p.restaurant ?? ''),
                rupees(num(p.amount)),
                <span class={p.status === 'SUCCEEDED' ? 'ok' : p.status === 'FAILED' ? 'bad' : 'warn'}>
                  {String(p.status)}
                </span>,
                <StatusBadge status={String(p.order_status)} />,
                p.card_attempt ? String(p.card_attempt) : <span class="muted">—</span>,
                dateTime(ms(p.succeeded_at ?? p.failed_at ?? p.created_at)),
              ])}
            />
          )}
        </section>
      )}

      {tab === 'customers' && (
        <section class="panel">
          <h2>Customers</h2>
          {!list ? (
            <Spinner />
          ) : (
            <Table
              head={['Name', 'Email', 'Phone', 'Orders', 'Spend', 'Joined']}
              rows={list.map((c) => [
                String(c.name),
                String(c.email),
                c.phone ? String(c.phone) : '—',
                num(c.orders),
                rupees(num(c.spend)),
                dateTime(ms(c.created_at)),
              ])}
            />
          )}
        </section>
      )}

      {tab === 'riders' && (
        <section class="panel">
          <h2>Riders</h2>
          {!list ? (
            <Spinner />
          ) : (
            <Table
              head={['Name', 'Email', 'Status', 'Load', 'Deliveries', 'Last seen', 'Location']}
              rows={list.map((r) => [
                String(r.name),
                String(r.email),
                <span class={`live-dot ${num(r.online) ? '' : 'off'}`}>{num(r.online) ? 'Online' : 'Offline'}</span>,
                `${num(r.active_count)} / ${num(r.capacity)}`,
                num(r.deliveries),
                r.last_seen_at ? timeAgo(ms(r.last_seen_at)) : '—',
                (r.last_lat ?? null) !== null ? `${num(r.last_lat).toFixed(4)}, ${num(r.last_lng).toFixed(4)}` : '—',
              ])}
            />
          )}
        </section>
      )}

      {tab === 'restaurants' && (
        <section class="panel">
          <h2>Restaurants</h2>
          {!list ? (
            <Spinner />
          ) : (
            <Table
              head={['Name', 'Login', 'Rating', 'Orders', 'Revenue', 'Prep', 'Status', '']}
              rows={list.map((r) => [
                r.slug ? <Link href={`/restaurant/${String(r.slug)}`}>{String(r.name)}</Link> : String(r.name),
                String(r.email),
                (r.rating ?? null) !== null ? `${num(r.rating).toFixed(1)}★` : '—',
                num(r.orders),
                rupees(num(r.revenue)),
                `${num(r.prep_minutes)} min`,
                num(r.is_open) ? <span class="ok">Open</span> : <span class="bad">Closed</span>,
                <button
                  type="button"
                  class="link-btn"
                  onClick={() => void toggleRestaurant(String(r.id), !num(r.is_open))}
                >
                  {num(r.is_open) ? 'Close' : 'Open'}
                </button>,
              ])}
            />
          )}
        </section>
      )}
    </main>
  );
}

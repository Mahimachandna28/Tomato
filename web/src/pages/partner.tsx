import { useEffect, useMemo, useState } from 'preact/hooks';
import {
  Empty,
  Field,
  Modal,
  Notice,
  Photo,
  Spinner,
  StatusBadge,
  useInterval,
  useTitle,
  VegMark,
} from '../components/ui';
import { api, errorText } from '../lib/api';
import { clock, dateTime, rupees, shortId, timeAgo } from '../lib/format';
import { toast } from '../lib/toast';
import type { Category, MenuItem, Order } from '../lib/types';

interface PartnerMenu {
  restaurant: {
    id: string;
    name: string;
    address: string | null;
    is_open: boolean;
    prep_minutes: number;
    profile: unknown;
  };
  items: MenuItem[];
  photos: Record<string, number>;
  categories: Category[];
}
interface Stats {
  all_time: { orders: number; revenue: number; delivered: number };
  today: { orders: number; revenue: number };
  avg_prep_minutes: number | null;
  by_status: Record<string, number>;
  top_items: { name: string; qty: number }[];
}

const food = (o: Order) => o.items.filter((i) => !/^(Delivery fee|Taxes)/.test(i.name));

function OrderTicket({ o, children }: { o: Order; children?: preact.ComponentChildren }) {
  return (
    <article class={`ticket ticket-${o.status.toLowerCase()}`}>
      <div class="ticket-head">
        <strong>{shortId(o.id)}</strong>
        <span class="muted small">{timeAgo(o.timestamps.created_at)}</span>
      </div>
      <ul>
        {food(o).map((i, n) => (
          <li key={n}>
            <strong>{i.quantity} ×</strong> {i.name}
          </li>
        ))}
      </ul>
      {o.notes && <p class="small ticket-note">“{o.notes}”</p>}
      <div class="ticket-foot">
        <span>{rupees(o.total)}</span>
        <span class={o.payment_status === 'SUCCEEDED' ? 'ok small' : 'warn small'}>
          {o.payment_status === 'SUCCEEDED' ? 'Paid' : 'Awaiting payment'}
        </span>
      </div>
      {o.rider && <p class="small muted">Rider: {o.rider.name}</p>}
      {children}
    </article>
  );
}

function MenuManager({ menu, reload }: { menu: PartnerMenu; reload: () => Promise<void> }) {
  const [edit, setEdit] = useState<MenuItem | null>(null);
  const [adding, setAdding] = useState(false);
  const [q, setQ] = useState('');
  const [form, setForm] = useState({
    name: '',
    description: '',
    price: '',
    section: '',
    category: '',
    is_veg: true,
    image: '',
  });
  const [busy, setBusy] = useState<string | null>(null);
  const items = menu.items.filter((i) => `${i.name} ${i.section}`.toLowerCase().includes(q.toLowerCase()));
  const sections = [...new Set(menu.items.map((i) => i.section))];
  const photoKeys = Object.keys(menu.photos);

  const update = async (i: MenuItem, body: Record<string, unknown>, msg: string) => {
    setBusy(i.id);
    try {
      await api('POST', `/api/partner/menu/${i.id}`, body);
      toast(msg, 'ok');
      await reload();
    } catch (e) {
      toast(errorText(e), 'error');
    } finally {
      setBusy(null);
    }
  };
  const create = async (e: Event) => {
    e.preventDefault();
    setBusy('new');
    try {
      await api('POST', '/api/partner/menu', {
        name: form.name.trim(),
        description: form.description.trim(),
        price: Number(form.price),
        section: form.section.trim(),
        category: form.category,
        is_veg: form.is_veg,
        image: form.image,
      });
      toast(`${form.name} added to your menu`, 'ok');
      setAdding(false);
      setForm({ name: '', description: '', price: '', section: '', category: '', is_veg: true, image: '' });
      await reload();
    } catch (e2) {
      toast(errorText(e2), 'error');
    } finally {
      setBusy(null);
    }
  };

  return (
    <section class="panel">
      <div class="panel-head">
        <h2>Menu ({menu.items.length} items)</h2>
        <button type="button" class="btn btn-primary btn-sm" onClick={() => setAdding(true)}>
          + Add item
        </button>
      </div>
      <input
        type="search"
        class="input-full"
        placeholder="Search your menu"
        aria-label="Search your menu"
        value={q}
        onInput={(e) => setQ((e.target as HTMLInputElement).value)}
      />
      <ul class="menu-admin">
        {items.map((i) => (
          <li key={i.id} class={i.is_available ? '' : 'off'}>
            <Photo photo={i.image} w={56} h={56} alt="" class="menu-admin-img" />
            <div class="menu-admin-info">
              <strong>
                <VegMark veg={i.is_veg} /> {i.name}
              </strong>
              <small class="muted">
                {i.section} · {rupees(i.price)}
                {i.bestseller ? ' · Bestseller' : ''}
              </small>
            </div>
            <label class="toggle" title="Available to order">
              <input
                type="checkbox"
                checked={i.is_available}
                disabled={busy === i.id}
                onChange={() =>
                  void update(
                    i,
                    { is_available: !i.is_available },
                    i.is_available ? `${i.name} marked out of stock` : `${i.name} is back in stock`,
                  )
                }
              />
              <span class="toggle-ui" aria-hidden="true" />
              <span class="sr-only">Available</span>
              <span class="small">{i.is_available ? 'In stock' : 'Out of stock'}</span>
            </label>
            <button type="button" class="link-btn" onClick={() => setEdit(i)}>
              Edit
            </button>
          </li>
        ))}
      </ul>

      <Modal open={!!edit} onClose={() => setEdit(null)} title="Edit menu item">
        {edit && (
          <form
            class="confirm stack"
            onSubmit={(e) => {
              e.preventDefault();
              const f = new FormData(e.target as HTMLFormElement);
              void update(
                edit,
                {
                  name: String(f.get('name')).trim(),
                  description: String(f.get('description')).trim(),
                  price: Number(f.get('price')),
                  bestseller: f.get('bestseller') === 'on',
                },
                'Menu item updated',
              ).then(() => setEdit(null));
            }}
          >
            <h3>Edit {edit.name}</h3>
            <Field label="Name">
              <input name="name" defaultValue={edit.name} required minLength={2} maxLength={80} />
            </Field>
            <Field label="Description">
              <textarea name="description" rows={3} maxLength={300} defaultValue={edit.description} />
            </Field>
            <Field label="Price (₹)" hint="Applies to new orders only">
              <input
                name="price"
                type="number"
                min={1}
                max={100000}
                step={1}
                defaultValue={String(edit.price)}
                required
              />
            </Field>
            <label class="check">
              <input type="checkbox" name="bestseller" defaultChecked={edit.bestseller} /> Show the Bestseller tag
            </label>
            <div class="row-end">
              <button type="button" class="btn btn-ghost" onClick={() => setEdit(null)}>
                Cancel
              </button>
              <button class="btn btn-primary" disabled={busy === edit.id}>
                Save
              </button>
            </div>
          </form>
        )}
      </Modal>

      <Modal open={adding} onClose={() => setAdding(false)} title="Add menu item">
        <form class="confirm stack" onSubmit={create}>
          <h3>Add a dish</h3>
          <Field label="Name">
            <input
              value={form.name}
              onInput={(e) => setForm({ ...form, name: (e.target as HTMLInputElement).value })}
              required
              minLength={2}
              maxLength={80}
            />
          </Field>
          <Field label="Description">
            <textarea
              rows={2}
              maxLength={300}
              value={form.description}
              onInput={(e) => setForm({ ...form, description: (e.target as HTMLTextAreaElement).value })}
            />
          </Field>
          <div class="form-2">
            <Field label="Price (₹)">
              <input
                type="number"
                min={1}
                max={100000}
                step={1}
                value={form.price}
                onInput={(e) => setForm({ ...form, price: (e.target as HTMLInputElement).value })}
                required
              />
            </Field>
            <Field label="Menu section">
              <input
                list="sections"
                value={form.section}
                onInput={(e) => setForm({ ...form, section: (e.target as HTMLInputElement).value })}
                required
                maxLength={40}
              />
              <datalist id="sections">
                {sections.map((x) => (
                  <option key={x} value={x} />
                ))}
              </datalist>
            </Field>
          </div>
          <div class="form-2">
            <Field label="Category">
              <select
                value={form.category}
                onChange={(e) => setForm({ ...form, category: (e.target as HTMLSelectElement).value })}
                required
              >
                <option value="">Choose…</option>
                {menu.categories.map((c) => (
                  <option key={c.slug} value={c.slug}>
                    {c.name}
                  </option>
                ))}
              </select>
            </Field>
            <Field label="Photo">
              <select
                value={form.image}
                onChange={(e) => setForm({ ...form, image: (e.target as HTMLSelectElement).value })}
                required
              >
                <option value="">Choose…</option>
                {photoKeys.map((k) => (
                  <option key={k} value={k}>
                    {k.replace(/_/g, ' ')}
                  </option>
                ))}
              </select>
            </Field>
          </div>
          {form.image && <Photo photo={form.image} w={320} h={160} alt="Selected photo" class="pick-preview" />}
          <label class="check">
            <input
              type="checkbox"
              checked={form.is_veg}
              onChange={(e) => setForm({ ...form, is_veg: (e.target as HTMLInputElement).checked })}
            />{' '}
            Vegetarian
          </label>
          <div class="row-end">
            <button type="button" class="btn btn-ghost" onClick={() => setAdding(false)}>
              Cancel
            </button>
            <button class="btn btn-primary" disabled={busy === 'new'}>
              Add to menu
            </button>
          </div>
        </form>
      </Modal>
    </section>
  );
}

export function PartnerPage() {
  const [orders, setOrders] = useState<Order[] | null>(null);
  const [menu, setMenu] = useState<PartnerMenu | null>(null);
  const [stats, setStats] = useState<Stats | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [tab, setTab] = useState<'live' | 'menu' | 'history' | 'insights'>('live');
  const [busy, setBusy] = useState<string | null>(null);
  const [rejecting, setRejecting] = useState<Order | null>(null);
  const [reason, setReason] = useState('Item out of stock');
  const name = menu?.restaurant.name ?? 'Restaurant';
  const incoming = (orders ?? []).filter((o) => o.status === 'PLACED');
  useTitle(
    incoming.some((o) => o.payment_status === 'SUCCEEDED') ? `(${incoming.length}) New orders` : `${name} · Partner`,
  );

  const loadOrders = async () => setOrders((await api<{ orders: Order[] }>('GET', '/api/orders?limit=100')).orders);
  const loadMenu = async () => setMenu(await api<PartnerMenu>('GET', '/api/partner/menu'));
  const loadStats = async () => setStats(await api<Stats>('GET', '/api/partner/stats'));
  useEffect(() => {
    Promise.all([loadMenu(), loadStats()]).catch((e) => setErr(errorText(e)));
  }, []);
  useInterval(async () => {
    try {
      await loadOrders();
      setErr(null);
    } catch (e) {
      setErr(errorText(e));
    }
  }, 5000);

  const move = async (o: Order, status: string, msg: string, extra: Record<string, unknown> = {}) => {
    setBusy(o.id);
    try {
      await api('POST', `/api/orders/${o.id}/status`, { status, ...extra });
      toast(msg, 'ok');
      await Promise.all([loadOrders(), loadStats()]);
    } catch (e) {
      toast(errorText(e), 'error');
    } finally {
      setBusy(null);
    }
  };
  const setOpen = async (is_open: boolean) => {
    try {
      await api('POST', '/api/partner/settings', { is_open });
      toast(is_open ? 'You are accepting orders' : 'Restaurant closed for new orders', 'ok');
      await loadMenu();
    } catch (e) {
      toast(errorText(e), 'error');
    }
  };
  const setPrep = async (prep_minutes: number) => {
    try {
      await api('POST', '/api/partner/settings', { prep_minutes });
      toast(`Preparation time set to ${prep_minutes} min`, 'ok');
      await loadMenu();
    } catch (e) {
      toast(errorText(e), 'error');
    }
  };

  const cols = useMemo(() => {
    const list = orders ?? [];
    return {
      incoming: list.filter((o) => o.status === 'PLACED'),
      preparing: list.filter((o) => o.status === 'ACCEPTED'),
      ready: list.filter((o) => o.status === 'READY'),
      out: list.filter((o) => o.status === 'PICKED_UP'),
      past: list.filter((o) => o.status === 'DELIVERED' || o.status === 'CANCELLED'),
    };
  }, [orders]);

  return (
    <main id="main" class="container page dash">
      <div class="dash-head">
        <div>
          <h1>{name}</h1>
          <p class="muted">Restaurant partner dashboard</p>
        </div>
        {menu && (
          <div class="dash-controls">
            <label class="field field-inline">
              <span class="field-label">Prep time</span>
              <select
                value={String(menu.restaurant.prep_minutes)}
                onChange={(e) => void setPrep(Number((e.target as HTMLSelectElement).value))}
              >
                {[10, 15, 20, 25, 30, 40, 50, 60].map((m) => (
                  <option key={m} value={m}>
                    {m} min
                  </option>
                ))}
              </select>
            </label>
            <label class={`toggle toggle-big ${menu.restaurant.is_open ? 'on' : ''}`}>
              <input
                type="checkbox"
                checked={menu.restaurant.is_open}
                onChange={() => void setOpen(!menu.restaurant.is_open)}
              />
              <span class="toggle-ui" aria-hidden="true" />
              {menu.restaurant.is_open ? 'Open for orders' : 'Closed'}
            </label>
          </div>
        )}
      </div>
      {err && <Notice kind="error">{err}</Notice>}

      <div class="stats">
        <div class="stat">
          <span>Orders today</span>
          <strong>{stats?.today.orders ?? '—'}</strong>
        </div>
        <div class="stat">
          <span>Revenue today</span>
          <strong>{stats ? rupees(stats.today.revenue) : '—'}</strong>
        </div>
        <div class="stat">
          <span>Avg. prep time</span>
          <strong>{typeof stats?.avg_prep_minutes === 'number' ? `${stats.avg_prep_minutes} min` : '—'}</strong>
        </div>
        <div class="stat">
          <span>Delivered (all time)</span>
          <strong>{stats?.all_time.delivered ?? '—'}</strong>
        </div>
      </div>

      <div class="tabs" role="tablist">
        {(
          [
            ['live', `Live orders`, cols.incoming.length + cols.preparing.length + cols.ready.length],
            ['menu', 'Menu', menu?.items.length ?? 0],
            ['history', 'History', cols.past.length],
            ['insights', 'Insights', null],
          ] as const
        ).map(([k, label, n]) => (
          <button
            key={k}
            type="button"
            role="tab"
            aria-selected={tab === k}
            class={tab === k ? 'on' : ''}
            onClick={() => setTab(k)}
          >
            {label} {n !== null && <span>{n}</span>}
          </button>
        ))}
      </div>

      {tab === 'live' && (
        <>
          {!orders && <Spinner />}
          <div class="board">
            <section class="board-col">
              <h2>
                New <span class="count">{cols.incoming.length}</span>
              </h2>
              {cols.incoming.length === 0 && <p class="muted small">No new orders</p>}
              {cols.incoming.map((o) => (
                <OrderTicket key={o.id} o={o}>
                  {o.payment_status !== 'SUCCEEDED' && (
                    <p class="small muted">You can accept once the customer has paid.</p>
                  )}
                  <div class="row-end">
                    <button
                      type="button"
                      class="btn btn-ghost btn-sm"
                      disabled={busy === o.id}
                      onClick={() => setRejecting(o)}
                    >
                      Reject
                    </button>
                    <button
                      type="button"
                      class="btn btn-primary btn-sm"
                      disabled={busy === o.id || o.payment_status !== 'SUCCEEDED'}
                      onClick={() => void move(o, 'ACCEPTED', `Order ${shortId(o.id)} accepted`)}
                    >
                      Accept
                    </button>
                  </div>
                </OrderTicket>
              ))}
            </section>
            <section class="board-col">
              <h2>
                Preparing <span class="count">{cols.preparing.length}</span>
              </h2>
              {cols.preparing.length === 0 && <p class="muted small">Nothing cooking</p>}
              {cols.preparing.map((o) => (
                <OrderTicket key={o.id} o={o}>
                  <p class="small muted">Accepted {clock(o.timestamps.accepted_at)}</p>
                  <div class="row-end">
                    <button
                      type="button"
                      class="btn btn-primary btn-sm"
                      disabled={busy === o.id}
                      onClick={() => void move(o, 'READY', `Order ${shortId(o.id)} is ready for pickup`)}
                    >
                      Mark ready
                    </button>
                  </div>
                </OrderTicket>
              ))}
            </section>
            <section class="board-col">
              <h2>
                Ready for pickup <span class="count">{cols.ready.length}</span>
              </h2>
              {cols.ready.length === 0 && <p class="muted small">No orders waiting</p>}
              {cols.ready.map((o) => (
                <OrderTicket key={o.id} o={o}>
                  <p class="small muted">{o.rider ? `${o.rider.name} is on the way` : 'Finding a rider…'}</p>
                  {o.rider && (
                    <div class="row-end">
                      <button
                        type="button"
                        class="btn btn-outline btn-sm"
                        disabled={busy === o.id}
                        onClick={() => void move(o, 'PICKED_UP', 'Handed over to the rider')}
                      >
                        Handed to rider
                      </button>
                    </div>
                  )}
                </OrderTicket>
              ))}
            </section>
            <section class="board-col">
              <h2>
                Out for delivery <span class="count">{cols.out.length}</span>
              </h2>
              {cols.out.length === 0 && <p class="muted small">None</p>}
              {cols.out.map((o) => (
                <OrderTicket key={o.id} o={o} />
              ))}
            </section>
          </div>
        </>
      )}

      {tab === 'menu' && (menu ? <MenuManager menu={menu} reload={loadMenu} /> : <Spinner />)}

      {tab === 'history' && (
        <section class="panel">
          {cols.past.length === 0 ? (
            <Empty title="No completed orders yet" />
          ) : (
            <div class="table-wrap">
              <table class="table">
                <thead>
                  <tr>
                    <th>Order</th>
                    <th>Placed</th>
                    <th>Items</th>
                    <th>Total</th>
                    <th>Status</th>
                  </tr>
                </thead>
                <tbody>
                  {cols.past.map((o) => (
                    <tr key={o.id}>
                      <td>{shortId(o.id)}</td>
                      <td>{dateTime(o.timestamps.created_at)}</td>
                      <td class="truncate-cell">
                        {food(o)
                          .map((i) => `${i.quantity}× ${i.name}`)
                          .join(', ')}
                      </td>
                      <td>{rupees(o.total)}</td>
                      <td>
                        <StatusBadge status={o.status} />
                        {o.cancel_reason && <small class="muted block">{o.cancel_reason}</small>}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </section>
      )}

      {tab === 'insights' && stats && (
        <div class="dash-grid">
          <section class="panel">
            <h2>All time</h2>
            <div class="kv">
              <span>Orders</span>
              <strong>{stats.all_time.orders}</strong>
              <span>Revenue (paid, not cancelled)</span>
              <strong>{rupees(stats.all_time.revenue)}</strong>
              <span>Delivered</span>
              <strong>{stats.all_time.delivered}</strong>
            </div>
            <h3>Orders by status</h3>
            <div class="bars">
              {Object.entries(stats.by_status).map(([k, n]) => (
                <div key={k} class="bar-row">
                  <span>{k}</span>
                  <span class="bar">
                    <span style={{ width: `${(n / Math.max(1, stats.all_time.orders)) * 100}%` }} />
                  </span>
                  <strong>{n}</strong>
                </div>
              ))}
            </div>
          </section>
          <section class="panel">
            <h2>Top dishes</h2>
            {stats.top_items.length === 0 ? (
              <p class="muted">No orders yet</p>
            ) : (
              <ol class="top-list">
                {stats.top_items.map((t) => (
                  <li key={t.name}>
                    <span>{t.name}</span>
                    <strong>{t.qty} sold</strong>
                  </li>
                ))}
              </ol>
            )}
          </section>
        </div>
      )}

      <Modal open={!!rejecting} onClose={() => setRejecting(null)} title="Reject order">
        {rejecting && (
          <div class="confirm">
            <h3>Reject order {shortId(rejecting.id)}?</h3>
            <p class="muted">The customer is notified with your reason.</p>
            <label class="field">
              <span class="field-label">Reason</span>
              <select value={reason} onChange={(e) => setReason((e.target as HTMLSelectElement).value)}>
                <option>Item out of stock</option>
                <option>Kitchen too busy</option>
                <option>Closing soon</option>
                <option>Cannot deliver this order</option>
              </select>
            </label>
            {rejecting.payment_status === 'SUCCEEDED' && (
              <Notice kind="info">This order is paid. It will be flagged for a refund by support.</Notice>
            )}
            <div class="row-end">
              <button type="button" class="btn btn-ghost" onClick={() => setRejecting(null)}>
                Back
              </button>
              <button
                type="button"
                class="btn btn-primary"
                onClick={() => {
                  const o = rejecting;
                  setRejecting(null);
                  void move(o, 'CANCELLED', `Order ${shortId(o.id)} rejected`, { reason });
                }}
              >
                Reject order
              </button>
            </div>
          </div>
        )}
      </Modal>
    </main>
  );
}

import { api, ago, every, h, mount, rupees, shortId, statusBadge, toast, toastError } from './lib.js';

const DISPATCH_LABEL = {
  NOT_STARTED: 'Waiting',
  SEARCHING: 'Finding a rider…',
  OFFERED: 'Offer sent to a rider',
  NO_RIDER: 'No rider free, retrying',
  ASSIGNED: 'Rider assigned',
  CLOSED: 'Closed',
};

export async function kitchenBoard(page, user) {
  const stats = h('div', { class: 'stats' });
  const board = h('div', { class: 'board' });
  let lastSig = '';

  async function setStatus(order, status, btn, reason) {
    btn.disabled = true;
    try {
      await api('POST', `/api/orders/${order.id}/status`, reason ? { status, reason } : { status });
      toast(
        status === 'ACCEPTED'
          ? `Accepted ${shortId(order.id)}`
          : status === 'READY'
            ? `${shortId(order.id)} is ready. Dispatching a rider.`
            : `Order ${shortId(order.id)} ${status.toLowerCase()}`,
        'ok',
      );
      await load(true);
    } catch (e) {
      toastError(e);
      btn.disabled = false;
    }
  }

  function ticket(o) {
    const unpaid = o.payment_status !== 'SUCCEEDED';
    const buttons = [];
    if (o.status === 'PLACED') {
      buttons.push(
        h(
          'button',
          {
            class: 'btn sm green',
            disabled: unpaid,
            title: unpaid ? 'Payment must succeed first' : '',
            onclick: (e) => setStatus(o, 'ACCEPTED', e.currentTarget),
          },
          'Accept',
        ),
        h(
          'button',
          {
            class: 'btn sm ghost',
            onclick: (e) =>
              confirm('Reject this order?') && setStatus(o, 'CANCELLED', e.currentTarget, 'Rejected by restaurant'),
          },
          'Reject',
        ),
      );
    } else if (o.status === 'ACCEPTED') {
      buttons.push(
        h('button', { class: 'btn sm', onclick: (e) => setStatus(o, 'READY', e.currentTarget) }, 'Mark ready'),
        h(
          'button',
          {
            class: 'btn sm ghost',
            onclick: (e) =>
              confirm('Cancel this order?') && setStatus(o, 'CANCELLED', e.currentTarget, 'Cancelled by restaurant'),
          },
          'Cancel',
        ),
      );
    }
    return h(
      'div',
      { class: 'ticket' },
      h(
        'div',
        { class: 'row between' },
        h('span', { class: 'id' }, shortId(o.id)),
        h('span', { class: 'muted small' }, ago(o.created_at)),
      ),
      h(
        'div',
        { class: 'items' },
        o.items.map((i) => h('div', {}, `${i.quantity} × ${i.name}`)),
      ),
      o.notes ? h('div', { class: 'small' }, `📝 ${o.notes}`) : null,
      h(
        'div',
        { class: 'row between' },
        h('b', {}, rupees(o.total)),
        o.status === 'PLACED'
          ? h('span', { class: `badge ${unpaid ? 'amber' : 'green'}` }, unpaid ? 'Awaiting payment' : 'Paid')
          : o.status === 'READY'
            ? h(
                'span',
                { class: `badge ${o.rider ? 'green' : 'blue'}` },
                o.rider ? `🛵 ${o.rider.name}` : (DISPATCH_LABEL[o.dispatch_status] ?? o.dispatch_status),
              )
            : statusBadge(o.status),
      ),
      o.batch_id ? h('span', { class: 'badge blue' }, 'Batched with another order') : null,
      buttons.length ? h('div', { class: 'row' }, buttons) : null,
    );
  }

  function column(title, orders, empty) {
    return h(
      'div',
      { class: 'col' },
      h('h3', {}, h('span', {}, title), h('span', {}, orders.length)),
      orders.length ? orders.map(ticket) : h('div', { class: 'empty small' }, empty),
    );
  }

  async function load(force = false) {
    const { orders } = await api('GET', '/api/orders?limit=100');
    const sig = JSON.stringify(orders.map((o) => [o.id, o.status, o.payment_status, o.dispatch_status, o.rider_id]));
    if (sig === lastSig && !force) return;
    lastSig = sig;
    const by = (s) => orders.filter((o) => o.status === s);
    const delivered = by('DELIVERED');
    mount(
      stats,
      h('div', { class: 'stat' }, h('div', { class: 'k' }, 'New'), h('div', { class: 'v' }, by('PLACED').length)),
      h(
        'div',
        { class: 'stat' },
        h('div', { class: 'k' }, 'In the kitchen'),
        h('div', { class: 'v' }, by('ACCEPTED').length),
      ),
      h(
        'div',
        { class: 'stat' },
        h('div', { class: 'k' }, 'Awaiting pickup'),
        h('div', { class: 'v' }, by('READY').length),
      ),
      h('div', { class: 'stat' }, h('div', { class: 'k' }, 'Delivered'), h('div', { class: 'v' }, delivered.length)),
      h(
        'div',
        { class: 'stat' },
        h('div', { class: 'k' }, 'Revenue (delivered)'),
        h('div', { class: 'v' }, rupees(delivered.reduce((s, o) => s + o.total, 0))),
      ),
    );
    mount(
      board,
      column('New orders', by('PLACED'), 'No new orders'),
      column('Preparing', by('ACCEPTED'), 'Nothing cooking'),
      column('Ready · rider', by('READY'), 'Nothing waiting'),
      column(
        'Out & done',
        orders.filter((o) => ['PICKED_UP', 'DELIVERED', 'CANCELLED'].includes(o.status)).slice(0, 12),
        'Nothing yet',
      ),
    );
  }

  mount(
    page,
    h(
      'div',
      { class: 'row between' },
      h('h2', { class: 'section-title' }, `${user.name}: kitchen`),
      h('span', { class: 'live-pill' }, h('span', { class: 'dot' }), 'Auto-refreshing'),
    ),
    stats,
    board,
  );
  every(2500, () => load(), page);
}

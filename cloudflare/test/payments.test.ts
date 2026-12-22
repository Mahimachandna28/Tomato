import { describe, expect, it } from 'vitest';
import { buildSignatureHeader } from '../src/payments/signature';
import { actors, call, db, pay, placeOrder, SECRET } from './helpers';

describe('payment webhook', () => {
  it('verifies HMAC-SHA256 over the raw body and marks the order paid', async () => {
    const a = await actors({ riders: 0, restaurants: 1, customers: 1 });
    const o = await placeOrder(a.customers[0]!.token, a.restaurants[0]!.id);
    const r = await pay(o.id, o.total, { id: 'evt_ok_' + o.id });
    expect(r.status).toBe(200);
    expect(r.body).toMatchObject({
      received: true,
      status: 'processed',
      order_id: o.id,
      payment_status: 'SUCCEEDED',
      order_status: 'PLACED',
    });
    const row = await db()
      .prepare('SELECT payment_status, paid_at FROM orders WHERE id = ?')
      .bind(o.id)
      .first<{ payment_status: string; paid_at: number }>();
    expect(row!.payment_status).toBe('SUCCEEDED');
    expect(row!.paid_at).toBeGreaterThan(0);
  });

  it('rejects missing, malformed, wrong-secret, tampered and stale signatures', async () => {
    const a = await actors({ riders: 0, restaurants: 1, customers: 1 });
    const o = await placeOrder(a.customers[0]!.token, a.restaurants[0]!.id);
    const raw = JSON.stringify({ id: 'evt_x', type: 'payment.succeeded', data: { order_id: o.id, amount: o.total } });
    const post = (headers: Record<string, string>, body = raw) =>
      call('POST', '/api/payments/webhook', { raw: body, headers: { 'Content-Type': 'application/json', ...headers } });

    expect((await post({})).body.error.code).toBe('SIGNATURE_MISSING');
    expect((await post({ 'X-Signature': 'garbage' })).body.error.code).toBe('SIGNATURE_MALFORMED');
    expect((await post({ 'X-Signature': await buildSignatureHeader('whsec_wrong', raw) })).body.error.code).toBe(
      'INVALID_SIGNATURE',
    );
    const sig = await buildSignatureHeader(SECRET, raw);
    const tampered = await post({ 'X-Signature': sig }, raw.replace(String(o.total), String(o.total - 1)));
    expect(tampered.status).toBe(401);
    expect(tampered.body.error.code).toBe('INVALID_SIGNATURE');
    // the same JSON re-serialized with different whitespace is a different raw body
    expect((await post({ 'X-Signature': sig }, JSON.stringify(JSON.parse(raw), null, 2))).body.error.code).toBe(
      'INVALID_SIGNATURE',
    );
    const stale = await pay(o.id, o.total, { ts: Math.floor(Date.now() / 1000) - 3600 });
    expect(stale.status).toBe(401);
    expect(stale.body.error.code).toBe('TIMESTAMP_OUT_OF_TOLERANCE');
    const future = await pay(o.id, o.total, { ts: Math.floor(Date.now() / 1000) + 3600 });
    expect(future.body.error.code).toBe('TIMESTAMP_OUT_OF_TOLERANCE');

    const row = await db()
      .prepare('SELECT payment_status FROM orders WHERE id = ?')
      .bind(o.id)
      .first<{ payment_status: string }>();
    expect(row!.payment_status).toBe('PENDING');
  });

  it('rejects duplicate events (409) and processes concurrent duplicates once', async () => {
    const a = await actors({ riders: 0, restaurants: 1, customers: 1 });
    const o = await placeOrder(a.customers[0]!.token, a.restaurants[0]!.id);
    const id = 'evt_dup_' + o.id;
    const results = await Promise.all(Array.from({ length: 5 }, () => pay(o.id, o.total, { id })));
    expect(results.filter((r) => r.status === 200)).toHaveLength(1);
    expect(results.filter((r) => r.status === 409 && r.body.error.code === 'DUPLICATE_EVENT')).toHaveLength(4);
    const n = await db()
      .prepare('SELECT count(*) AS n FROM payment_events WHERE event_id = ?')
      .bind(id)
      .first<{ n: number }>();
    expect(n!.n).toBe(1);
  });

  it('rejects amount mismatch (422) and unknown orders (404)', async () => {
    const a = await actors({ riders: 0, restaurants: 1, customers: 1 });
    const o = await placeOrder(a.customers[0]!.token, a.restaurants[0]!.id);
    const mm = await pay(o.id, o.total + 1);
    expect(mm.status).toBe(422);
    expect(mm.body.error.code).toBe('AMOUNT_MISMATCH');
    // the rejected payment leaves the order unpaid: the restaurant still cannot accept it
    const view = await call('GET', `/api/orders/${o.id}`, { token: a.customers[0]!.token });
    expect(view.body.payment_status).not.toBe('SUCCEEDED');
    const acc = await call('POST', `/api/orders/${o.id}/status`, {
      token: a.restaurants[0]!.token,
      body: { status: 'ACCEPTED' },
    });
    expect(acc.status).toBe(409);
    const nf = await pay(crypto.randomUUID(), 100);
    expect(nf.status).toBe(404);
    expect(nf.body.error.code).toBe('ORDER_NOT_FOUND');
  });

  it('payment.failed keeps the order unacceptable; a later success unlocks it', async () => {
    const a = await actors({ riders: 0, restaurants: 1, customers: 1 });
    const o = await placeOrder(a.customers[0]!.token, a.restaurants[0]!.id);
    const f = await pay(o.id, o.total, { type: 'payment.failed' });
    expect(f.status).toBe(200);
    expect(f.body.payment_status).toBe('FAILED');
    const acc = await call('POST', `/api/orders/${o.id}/status`, {
      token: a.restaurants[0]!.token,
      body: { status: 'ACCEPTED' },
    });
    expect(acc.body.error.code).toBe('PAYMENT_REQUIRED');
    expect((await pay(o.id, o.total)).body.payment_status).toBe('SUCCEEDED');
    expect(
      (
        await call('POST', `/api/orders/${o.id}/status`, {
          token: a.restaurants[0]!.token,
          body: { status: 'ACCEPTED' },
        })
      ).status,
    ).toBe(200);
  });

  it('the database refuses ACCEPTED without a successful payment (constraint backstop)', async () => {
    const a = await actors({ riders: 0, restaurants: 1, customers: 1 });
    const o = await placeOrder(a.customers[0]!.token, a.restaurants[0]!.id);
    await expect(db().prepare("UPDATE orders SET status = 'ACCEPTED' WHERE id = ?").bind(o.id).run()).rejects.toThrow(
      /CHECK constraint/,
    );
  });
});

import request from 'supertest';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createApp } from '../../src/app';
import { env } from '../../src/config/env';
import { prisma } from '../../src/database/prisma';
import { closeQueues } from '../../src/queues/queues';
import { resetState } from '../helpers/db';
import { createAdmin, createCustomer, createRestaurant } from '../helpers/factories';
import { placeOrder } from '../helpers/orders';

const app = createApp();
const auth = (token: string) => ({ Authorization: `Bearer ${token}` });

describe('web app hosting', () => {
  it('serves the single-page app at / with a strict self-only CSP', async () => {
    const res = await request(app).get('/');
    expect(res.status).toBe(200);
    expect(res.headers['content-type']).toMatch(/text\/html/);
    expect(res.text).toContain('<script type="module" src="/assets/app.js"></script>');
    const csp = res.headers['content-security-policy'];
    expect(csp).toContain("script-src 'self'");
    expect(csp).toContain("connect-src 'self'");
    expect(csp).not.toContain('unsafe-inline');
    expect(csp).not.toContain('unsafe-eval');
  });

  it('serves every module the app imports, and nothing outside web/assets', async () => {
    // The TypeScript app is bundled into app.js (+ app.css); config.js stays a
    // separate runtime file so a deploy can point the app at another API.
    const files = ['app.js', 'app.css', 'config.js', 'favicon.svg'];
    for (const f of files) {
      const res = await request(app).get(`/assets/${f}`);
      expect(res.status, f).toBe(200);
    }
    const imports = new Set<string>();
    for (const f of files.filter((x) => x.endsWith('.js'))) {
      const src = (await request(app).get(`/assets/${f}`)).text;
      for (const m of src.matchAll(/from\s*['"]\.\/([\w-]+\.js)['"]/g)) imports.add(m[1]!);
    }
    expect(imports.has('config.js'), 'app.js imports the runtime config').toBe(true);
    for (const f of imports) expect(files, `imported module ${f}`).toContain(f);
    expect((await request(app).get('/assets/../package.json')).status).toBe(404);
    expect((await request(app).get('/assets/missing.js')).body.error.code).toBe('ROUTE_NOT_FOUND');
  });

  it('does not change API responses or error format', async () => {
    const res = await request(app).get('/api/nope');
    expect(res.status).toBe(404);
    expect(res.body).toEqual({ success: false, error: { code: 'ROUTE_NOT_FOUND', message: expect.any(String) } });
  });
});

describe('APIs used by the web app', () => {
  beforeEach(async () => {
    await closeQueues();
    await resetState();
  });
  afterEach(() => {
    env.EVAL_MODE = true;
  });

  it('GET /api/restaurants lists restaurants for signed-in users only', async () => {
    const customer = await createCustomer();
    const r = await createRestaurant();
    expect((await request(app).get('/api/restaurants')).status).toBe(401);
    const res = await request(app).get('/api/restaurants').set(auth(customer.token));
    expect(res.status).toBe(200);
    expect(res.body.restaurants).toEqual([
      expect.objectContaining({
        id: r.id,
        name: 'Test Restaurant',
        lat: expect.any(Number),
        lng: expect.any(Number),
        prep_minutes: 15,
        is_open: true,
      }),
    ]);
  });

  it('demo payment signs and applies a real payment.succeeded event for the order owner', async () => {
    const customer = await createCustomer();
    const restaurant = await createRestaurant();
    const order = (await placeOrder(app, customer.token, restaurant.id, { total: 420 })).body;

    const res = await request(app).post(`/api/eval/payments/${order.id}/succeed`).set(auth(customer.token)).send({});
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({
      status: 'processed',
      payment_status: 'SUCCEEDED',
      event_id: expect.stringMatching(/^evt_demo_/),
    });

    // Same path as the webhook: a recorded, verified provider event with the order total.
    const events = await prisma.paymentEvent.findMany({ where: { orderId: order.id } });
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({
      id: res.body.event_id,
      type: 'payment.succeeded',
      amount: 420,
      status: 'PROCESSED',
    });
    expect((await request(app).get(`/api/orders/${order.id}`).set(auth(customer.token))).body.payment_status).toBe(
      'SUCCEEDED',
    );
    // The restaurant can now accept.
    const accept = await request(app)
      .post(`/api/orders/${order.id}/status`)
      .set(auth(restaurant.token))
      .send({ status: 'ACCEPTED' });
    expect(accept.status).toBe(200);

    // Paying again is an idempotent no-op.
    const again = await request(app).post(`/api/eval/payments/${order.id}/succeed`).set(auth(customer.token)).send({});
    expect(again.status).toBe(200);
    expect(again.body.status).toBe('ignored');
  });

  it('demo payment enforces ownership and roles', async () => {
    const owner = await createCustomer();
    const other = await createCustomer();
    const restaurant = await createRestaurant();
    const admin = await createAdmin();
    const order = (await placeOrder(app, owner.token, restaurant.id)).body;
    const url = `/api/eval/payments/${order.id}/succeed`;

    expect((await request(app).post(url).send({})).status).toBe(401);
    const foreign = await request(app).post(url).set(auth(other.token)).send({});
    expect(foreign.status).toBe(403);
    expect(foreign.body.error.code).toBe('FORBIDDEN_OWNERSHIP');
    expect((await request(app).post(url).set(auth(restaurant.token)).send({})).status).toBe(403);
    expect(
      (await request(app).post('/api/eval/payments/not-a-uuid/succeed').set(auth(owner.token)).send({})).status,
    ).toBe(400);
    expect((await request(app).post(url).set(auth(admin.token)).send({})).status).toBe(200);
  });

  it('demo payment does not exist when EVAL_MODE is off', async () => {
    const customer = await createCustomer();
    const restaurant = await createRestaurant();
    const order = (await placeOrder(app, customer.token, restaurant.id)).body;
    env.EVAL_MODE = false;
    const res = await request(app).post(`/api/eval/payments/${order.id}/succeed`).set(auth(customer.token)).send({});
    expect(res.status).toBe(404);
    expect(res.body.error.code).toBe('ROUTE_NOT_FOUND');
    expect(await prisma.paymentEvent.count()).toBe(0);
  });
});

import { exports } from 'cloudflare:workers';
import { afterEach, describe, expect, it } from 'vitest';
import { STATIC_BINARY } from '../src/generated/static-assets';
import type { AiProvider } from '../../src/modules/support/providers/types';
import { setAiProviderOverride } from '../src/support/service';
import { actors, call, db, parkAllRiders, readyOrder, waitForOffer } from './helpers';

afterEach(() => setAiProviderOverride(undefined));

describe('support assistant', () => {
  it('without an AI key, answers deterministically from real DB data', async () => {
    const a = await actors({ riders: 0, restaurants: 1, customers: 2 });
    const o = (
      await call('POST', '/api/orders', {
        token: a.customers[0]!.token,
        headers: { 'Idempotency-Key': crypto.randomUUID() },
        body: { restaurant_id: a.restaurants[0]!.id, total: 300 },
      })
    ).body;
    const r = await call('POST', '/api/support/ask', {
      token: a.customers[0]!.token,
      body: { question: 'Where is my order?', order_id: o.id },
    });
    expect(r.status).toBe(200);
    expect(r.body.mode).toBe('fallback');
    expect(r.body.fallback_reason).toBe('provider_disabled');
    expect(r.body.grounded).toBe(true);
    expect(r.body.answer).toContain('Eval Restaurant');
    expect(r.body.answer.toLowerCase()).toContain('payment is pending');
    // the order has no rider: the answer must not invent one
    expect(r.body.answer).not.toMatch(/rider is|km/);

    expect(
      (
        await call('POST', '/api/support/ask', {
          token: a.customers[1]!.token,
          body: { question: 'status?', order_id: o.id },
        })
      ).status,
    ).toBe(403);
  });

  it('delay questions classify the delay and store it; admins can read the report', async () => {
    const a = await actors({ riders: 0, restaurants: 1, customers: 1 });
    const o = (
      await call('POST', '/api/orders', {
        token: a.customers[0]!.token,
        headers: { 'Idempotency-Key': crypto.randomUUID() },
        body: { restaurant_id: a.restaurants[0]!.id, total: 300 },
      })
    ).body;
    const r = await call('POST', '/api/support/ask', {
      token: a.customers[0]!.token,
      body: { question: 'Why is my order late?', order_id: o.id },
    });
    expect(r.status).toBe(200);
    expect(r.body.delay_classification).toBeTruthy();
    expect(r.body.tools_used.map((t: { name: string }) => t.name)).toContain('classifyDelay');
    const n = await db()
      .prepare('SELECT count(*) AS n FROM delay_classifications WHERE order_id = ?')
      .bind(o.id)
      .first<{ n: number }>();
    expect(n!.n).toBe(1);
  });

  it('uses the AI provider with tools, and falls back when the answer is not grounded', async () => {
    await parkAllRiders();
    const a = await actors({ riders: 1, restaurants: 1, customers: 1 });
    const o = await readyOrder(a);
    await waitForOffer(a.riders[0]!, o.id);

    const scripted = (finalText: string): AiProvider =>
      ({
        name: 'scripted',
        model: 'scripted-1',
        open: () => {
          let step = 0;
          return {
            start: async () => ({
              stop: 'tool_use',
              text: '',
              toolCalls: [
                { id: 't1', name: 'getCustomerOrder', input: { orderId: o.id, customerId: a.customers[0]!.id } },
              ],
            }),
            continueWith: async () => {
              step++;
              return { stop: 'end', text: finalText, toolCalls: [] };
            },
          } as never;
        },
      }) as never;

    setAiProviderOverride(scripted('Your order is ready and waiting for a rider.'));
    const ok = await call('POST', '/api/support/ask', {
      token: a.customers[0]!.token,
      body: { question: 'status?', order_id: o.id },
    });
    expect(ok.status).toBe(200);
    expect(ok.body.mode).toBe('ai');
    expect(ok.body.answer).toBe('Your order is ready and waiting for a rider.');

    setAiProviderOverride(scripted('Your order status is DELIVERED.'));
    const bad = await call('POST', '/api/support/ask', {
      token: a.customers[0]!.token,
      body: { question: 'status?', order_id: o.id },
    });
    expect(bad.body.mode).toBe('fallback');
    expect(bad.body.fallback_reason).toMatch(/^grounding_/);
    expect(bad.body.fallback_reason).toBe('grounding_unsupported_status');
    expect(bad.body.answer).not.toContain('DELIVERED');
    expect(bad.body.answer).toContain('is ready at the restaurant');
  });
});

describe('evaluator endpoints', () => {
  it('POST /api/eval/actors creates usable riders, restaurants and customers', async () => {
    const r = await call('POST', '/api/eval/actors', {
      body: { riders: 3, restaurants: 2, customers: 2, rider_capacity: 2, near: { lat: 12.97, lng: 77.59 } },
    });
    expect(r.status).toBe(201);
    expect(r.body.riders).toHaveLength(3);
    expect(r.body.restaurants).toHaveLength(2);
    expect(r.body.customers).toHaveLength(2);
    expect(r.body.riders[0]).toMatchObject({ capacity: 2 });
    const me = await call('GET', '/api/auth/me', { token: r.body.riders[0].token });
    expect(me.body.user.role).toBe('rider');
    expect(me.body.user.actor_id).toBe(r.body.riders[0].id);
    const prof = await call('GET', `/api/riders/${r.body.riders[0].id}`, { token: r.body.riders[0].token });
    expect(prof.body.status).toBe('ONLINE');
    const v = await call('POST', '/api/eval/actors', { body: { riders: -1 } });
    expect(v.status).toBe(400);
  });

  it('the demo payment endpoint signs and applies a real webhook event for the owner only', async () => {
    const a = await actors({ riders: 0, restaurants: 1, customers: 2 });
    const o = (
      await call('POST', '/api/orders', {
        token: a.customers[0]!.token,
        headers: { 'Idempotency-Key': crypto.randomUUID() },
        body: { restaurant_id: a.restaurants[0]!.id, total: 300 },
      })
    ).body;
    expect((await call('POST', `/api/eval/payments/${o.id}/succeed`, { token: a.customers[1]!.token })).status).toBe(
      403,
    );
    const r = await call('POST', `/api/eval/payments/${o.id}/succeed`, { token: a.customers[0]!.token });
    expect(r.status).toBe(200);
    expect(r.body.payment_status).toBe('SUCCEEDED');
  });
});

describe('platform endpoints', () => {
  it('health, readiness, metrics, OpenAPI and docs', async () => {
    expect((await call('GET', '/health')).body.status).toBe('ok');
    const ready = await call('GET', '/ready');
    expect(ready.status).toBe(200);
    expect(ready.body.checks).toEqual({ d1: 'ok', coordinator: 'ok', secrets: 'ok' });
    const m = await call('GET', '/metrics');
    expect(m.status).toBe(200);
    expect(m.body).toContain('tomato_riders_online');
    const spec = await call('GET', '/openapi.json');
    expect(spec.body.openapi).toMatch(/^3\./);
    for (const p of [
      '/api/orders',
      '/api/orders/{id}/status',
      '/api/riders/{id}/location',
      '/api/riders/{id}/offers/{offerId}/accept',
      '/api/riders/{id}/offers',
      '/api/orders/{id}',
      '/api/orders/{id}/track',
      '/api/support/ask',
      '/api/payments/webhook',
      '/api/eval/actors',
    ]) {
      expect(spec.body.paths, p).toHaveProperty([p]);
    }
    const docs = await call('GET', '/docs');
    expect(docs.status).toBe(200);
    expect(docs.body).toContain('swagger-ui');
  });
});

describe('web app (served by the Worker)', () => {
  it('serves index.html, assets with CSP, SPA fallback, and 404 for missing files', async () => {
    const home = await call('GET', '/');
    expect(home.status).toBe(200);
    expect(home.headers.get('Content-Type')).toContain('text/html');
    expect(home.headers.get('Content-Security-Policy')).toContain("default-src 'self'");
    expect(String(home.body)).toContain('assets/app.js');
    const js = await call('GET', '/assets/config.js');
    expect(js.status).toBe(200);
    expect(js.headers.get('Content-Type')).toContain('javascript');
    expect(String(js.body)).toContain("API_BASE = ''");
    const spa = await call('GET', '/track/some-order');
    expect(spa.status).toBe(200);
    expect(String(spa.body)).toContain('assets/app.js');
    expect((await call('GET', '/assets/nope.js')).status).toBe(404);
    expect((await call('GET', '/swagger/swagger-ui-bundle.js')).status).toBe(200);
    expect((await call('GET', '/api/unknown')).body.error.code).toBe('ROUTE_NOT_FOUND');
  });

  it('serves the self-hosted brand fonts byte-for-byte as font/woff2, with their licences', async () => {
    const worker = (exports as unknown as { default: Fetcher }).default;
    const css = await call('GET', '/assets/app.css');
    expect(String(css.body)).toContain('fonts/fredoka-latin.woff2');
    expect(String(css.body)).toContain('Nunito Sans');
    for (const name of ['fredoka-latin', 'fredoka-latin-ext', 'nunito-sans-latin', 'nunito-sans-latin-ext']) {
      const path = `/assets/fonts/${name}.woff2`;
      const res = await worker.fetch(new Request(`https://tomato.test${path}`));
      expect(res.status).toBe(200);
      expect(res.headers.get('Content-Type')).toBe('font/woff2');
      expect(res.headers.get('Cache-Control')).toContain('max-age=');
      const got = new Uint8Array(await res.arrayBuffer());
      const want = Uint8Array.from(atob(STATIC_BINARY[path]!), (c) => c.charCodeAt(0));
      expect(got.length).toBeGreaterThan(1000);
      expect(got).toEqual(want);
      // WOFF2 signature 'wOF2': a text round-trip would have corrupted it
      expect(String.fromCharCode(...got.slice(0, 4))).toBe('wOF2');
    }
    expect((await call('GET', '/assets/fonts/OFL-Fredoka.txt')).status).toBe(200);
    expect((await call('GET', '/assets/fonts/OFL-NunitoSans.txt')).status).toBe(200);
  });
});

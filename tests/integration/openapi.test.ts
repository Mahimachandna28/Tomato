import request from 'supertest';
import { describe, expect, it } from 'vitest';
import { createApp } from '../../src/app';
import { openApiSpec } from '../../src/docs/openapi';

const app = createApp();

/** Every route the API mounts (method + OpenAPI path). */
const ROUTES: [string, string][] = [
  ['get', '/health'],
  ['get', '/ready'],
  ['get', '/metrics'],
  ['post', '/api/auth/register'],
  ['post', '/api/auth/login'],
  ['get', '/api/auth/me'],
  ['post', '/api/orders'],
  ['get', '/api/orders'],
  ['get', '/api/orders/{id}'],
  ['post', '/api/orders/{id}/status'],
  ['get', '/api/orders/{id}/eta'],
  ['get', '/api/orders/{id}/track'],
  ['post', '/api/payments/webhook'],
  ['get', '/api/riders/nearby'],
  ['get', '/api/riders/{id}'],
  ['post', '/api/riders/{id}/location'],
  ['get', '/api/riders/{id}/offers'],
  ['post', '/api/riders/{id}/offers/{offerId}/accept'],
  ['post', '/api/riders/{id}/offers/{offerId}/reject'],
  ['post', '/api/support/ask'],
  ['get', '/api/support/delays'],
  ['post', '/api/eval/actors'],
  ['post', '/api/eval/payments/{orderId}/succeed'],
  ['get', '/api/restaurants'],
];

describe('OpenAPI documentation', () => {
  it('documents every mounted route and nothing else', () => {
    const documented = Object.entries(openApiSpec.paths).flatMap(([path, ops]) =>
      Object.keys(ops).map((m) => `${m} ${path}`),
    );
    expect(documented.sort()).toEqual(ROUTES.map(([m, p]) => `${m} ${p}`).sort());
  });

  it('documents the evaluation contracts', () => {
    const paths = openApiSpec.paths as unknown as Record<string, Record<string, { parameters?: { name: string }[] }>>;
    expect(paths['/api/orders']!.post!.parameters!.map((p) => p.name)).toContain('Idempotency-Key');
    expect(paths['/api/payments/webhook']!.post!.parameters!.map((p) => p.name)).toContain('X-Signature');
    expect(openApiSpec.components.schemas.Order.required).toEqual(['id', 'status', 'total']);
    expect(openApiSpec.components.schemas.Error.required).toEqual(['success', 'error']);
  });

  it('serves the spec as JSON and Swagger UI at /docs', async () => {
    const spec = await request(app).get('/openapi.json');
    expect(spec.status).toBe(200);
    expect(spec.body.openapi).toBe('3.0.3');
    expect(Object.keys(spec.body.paths)).toHaveLength(Object.keys(openApiSpec.paths).length);

    const ui = await request(app).get('/docs/').redirects(1);
    expect(ui.status).toBe(200);
    expect(ui.text).toContain('swagger-ui');
    expect(ui.headers['content-security-policy']).toContain("style-src 'self' 'unsafe-inline'");
  });

  it('every mounted route answers (no route is documented but missing)', async () => {
    const id = '00000000-0000-4000-8000-000000000000';
    for (const [method, path] of ROUTES) {
      const url = path.replace('{id}', id).replace('{offerId}', id).replace('{orderId}', id);
      const res = await (request(app) as unknown as Record<string, (u: string) => request.Test>)[method]!(url);
      expect(res.body?.error?.code, `${method} ${url}`).not.toBe('ROUTE_NOT_FOUND');
    }
  });
});

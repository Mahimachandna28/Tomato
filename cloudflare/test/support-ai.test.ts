// AI support (M7): the provider is scripted or its HTTP API is mocked, so these
// tests never call a paid model. They cover ownership, unknown orders, delayed,
// delivered and unassigned orders, provider timeouts, unavailability, invalid
// responses and grounding rejections, and the real Anthropic SDK wire format.
import { afterEach, describe, expect, it, vi } from 'vitest';
import { AnthropicProvider } from '../../src/modules/support/providers/anthropic.provider';
import { OpenAiProvider } from '../../src/modules/support/providers/openai.provider';
import type { AiProvider, AssistantTurn } from '../../src/modules/support/providers/types';
import { providerFailureReason, setAiDeadlineOverride, setAiProviderOverride } from '../src/support/service';
import { actors, call, db, NEAR, parkAllRiders, place, readyOrder, setStatus, waitForOffer } from './helpers';

afterEach(() => {
  setAiProviderOverride(undefined);
  setAiDeadlineOverride(undefined);
  vi.restoreAllMocks();
});

type Step = (ctx: { orderId: string; customerId: string; results: string[] }) => AssistantTurn;

/** A provider that plays fixed turns; records what the tools returned. */
function scripted(steps: Step[], seen: { opened: number; results: string[] } = { opened: 0, results: [] }) {
  const provider: AiProvider = {
    name: 'scripted',
    model: 'scripted-1',
    open: () => {
      seen.opened++;
      let i = 0;
      let ids = { orderId: '', customerId: '' };
      const next = () => steps[Math.min(i++, steps.length - 1)]!({ ...ids, results: seen.results });
      return {
        start: async (user: string) => {
          ids = {
            orderId: /Order id: (\S+)/.exec(user)![1]!,
            customerId: /Customer id: (\S+)/.exec(user)![1]!,
          };
          return next();
        },
        continueWith: async (results) => {
          seen.results.push(...results.map((r) => r.content));
          return next();
        },
      };
    },
  };
  return { provider, seen };
}

const tool =
  (...names: string[]): Step =>
  ({ orderId, customerId }) => ({
    stop: 'tool_use',
    text: '',
    toolCalls: names.map((name, k) => ({
      id: `t${k}`,
      name,
      input: name === 'classifyDelay' ? { orderId } : { orderId, customerId },
    })),
  });
const say =
  (text: string): Step =>
  () => ({ stop: 'end', text, toolCalls: [] });

async function ask(token: string, question: string, orderId?: string) {
  return call('POST', '/api/support/ask', { token, body: orderId ? { question, order_id: orderId } : { question } });
}

/** READY order with an assigned rider who has reported a location. */
async function assignedOrder() {
  await parkAllRiders();
  const a = await actors({ riders: 1, restaurants: 1, customers: 2 });
  const rider = a.riders[0]!;
  await place(rider.id, rider.token, NEAR.lat + 0.004, NEAR.lng);
  const o = await readyOrder(a);
  const offer = await waitForOffer(rider, o.id);
  expect(
    (await call('POST', `/api/riders/${rider.id}/offers/${offer.offer_id}/accept`, { token: rider.token })).status,
  ).toBe(200);
  return { a, o, rider };
}

describe('AI support: answers grounded in real order data', () => {
  it('"Where is my order?" uses the order and live rider location tools and answers in AI mode', async () => {
    const { a, o } = await assignedOrder();
    const { provider, seen } = scripted([
      tool('getCustomerOrder', 'getLatestRiderLocation'),
      say(
        'Your order is ready at the restaurant and your rider has it assigned. The rider reported a location a few seconds ago.',
      ),
    ]);
    setAiProviderOverride(provider);
    const r = await ask(a.customers[0]!.token, 'Where is my order?', o.id);
    expect(r.status).toBe(200);
    expect(r.body).toMatchObject({ mode: 'ai', provider: 'scripted', grounded: true, order_id: o.id });
    expect(r.body).not.toHaveProperty('fallback_reason');
    expect(r.body.tools_used).toEqual([
      { name: 'getCustomerOrder', ok: true },
      { name: 'getLatestRiderLocation', ok: true },
    ]);
    // the tools gave the model the real status and a live rider position
    const order = JSON.parse(seen.results[0]!);
    expect(order.data.status).toBe('READY');
    expect(order.data.rider).toBeTruthy();
    const loc = JSON.parse(seen.results[1]!);
    expect(loc.data.available).toBe(true);
    expect(loc.data.age_seconds).toBeLessThan(30);
  });

  it('without order_id, a customer gets their latest order', async () => {
    const { a, o } = await assignedOrder();
    setAiProviderOverride(scripted([tool('getCustomerOrder'), say('Your order is ready at the restaurant.')]).provider);
    const r = await ask(a.customers[0]!.token, 'What is happening with my delivery?');
    expect(r.status).toBe(200);
    expect(r.body.order_id).toBe(o.id);
    expect(r.body.mode).toBe('ai');
  });

  it('"Why is my order late?" classifies the delay from real timestamps', async () => {
    const { a, o } = await assignedOrder();
    // the order was placed 75 minutes ago and is still waiting for pickup
    await db()
      .prepare('UPDATE orders SET created_at = created_at - 4500000, paid_at = paid_at - 4500000 WHERE id = ?')
      .bind(o.id)
      .run();
    const { provider, seen } = scripted([
      tool('getCustomerOrder', 'classifyDelay'),
      say(
        'Sorry, your order is running behind its expected time. It is ready at the restaurant and waiting for pickup.',
      ),
    ]);
    setAiProviderOverride(provider);
    const r = await ask(a.customers[0]!.token, 'Why is my order late?', o.id);
    expect(r.status).toBe(200);
    expect(r.body.mode).toBe('ai');
    expect(r.body.delay_classification).toMatchObject({ is_late: true });
    expect(r.body.delay_classification.minutes_late).toBeGreaterThan(0);
    expect(JSON.parse(seen.results[1]!).data.is_late).toBe(true);
    const stored = await db()
      .prepare('SELECT is_late FROM delay_classifications WHERE id = ?')
      .bind(r.body.delay_classification.id)
      .first<{ is_late: number }>();
    expect(stored!.is_late).toBe(1);
  });

  it('a delivered order: the AI may say DELIVERED; location is reported as no longer shared', async () => {
    const { a, o, rider } = await assignedOrder();
    expect((await setStatus(rider.token, o.id, 'PICKED_UP')).status).toBe(200);
    expect((await setStatus(rider.token, o.id, 'DELIVERED')).status).toBe(200);
    const { provider, seen } = scripted([
      tool('getCustomerOrder', 'getLatestRiderLocation'),
      say('Your order status is DELIVERED, so live rider location is no longer shared.'),
    ]);
    setAiProviderOverride(provider);
    const r = await ask(a.customers[0]!.token, 'Where is my order?', o.id);
    expect(r.body.mode).toBe('ai');
    expect(JSON.parse(seen.results[1]!).data).toMatchObject({ available: false, reason: 'order_completed' });

    // without the AI, the fallback says the same from the same data
    setAiProviderOverride(null);
    const f = await ask(a.customers[0]!.token, 'Where is my order?', o.id);
    expect(f.body.mode).toBe('fallback');
    expect(f.body.answer).toContain('has been delivered');
    expect(f.body.answer).toContain('no longer shared');
  });

  it('an order with no rider: claiming a pickup is rejected; the fallback says no rider is assigned', async () => {
    await parkAllRiders();
    const a = await actors({ riders: 0, restaurants: 1, customers: 1 });
    const o = await readyOrder(a);
    const { provider, seen } = scripted([
      tool('getCustomerOrder', 'getLatestRiderLocation'),
      say('Your rider has PICKED_UP the order and is 2 minutes away.'),
    ]);
    setAiProviderOverride(provider);
    const r = await ask(a.customers[0]!.token, 'Where is my order?', o.id);
    expect(JSON.parse(seen.results[1]!).data).toMatchObject({ available: false, reason: 'no_rider_assigned' });
    expect(r.body.mode).toBe('fallback');
    expect(r.body.fallback_reason).toBe('grounding_unsupported_status');
    expect(r.body.answer).toContain('No rider has been assigned yet');
    expect(r.body.answer).not.toContain('PICKED_UP');

    setAiProviderOverride(
      scripted([
        tool('getCustomerOrder', 'getLatestRiderLocation'),
        say('Your order is ready; no rider is assigned yet.'),
      ]).provider,
    );
    expect((await ask(a.customers[0]!.token, 'Where is my order?', o.id)).body.mode).toBe('ai');
  });
});

describe('AI support: access control (the provider is never called)', () => {
  it("another customer's order is 403, an unknown order is 404, riders and restaurants are 403", async () => {
    const { a, o, rider } = await assignedOrder();
    const { provider, seen } = scripted([tool('getCustomerOrder'), say('ok')]);
    setAiProviderOverride(provider);
    const other = await ask(a.customers[1]!.token, 'Where is my order?', o.id);
    expect(other.status).toBe(403);
    expect(other.body.error.code).toBe('FORBIDDEN_OWNERSHIP');
    const unknown = await ask(a.customers[0]!.token, 'Where is my order?', crypto.randomUUID());
    expect(unknown.status).toBe(404);
    expect(unknown.body.error.code).toBe('ORDER_NOT_FOUND');
    expect((await ask(rider.token, 'Where is my order?', o.id)).status).toBe(403);
    expect((await ask(a.restaurants[0]!.token, 'Where is my order?', o.id)).status).toBe(403);
    expect((await call('POST', '/api/support/ask', { body: { question: 'hi', order_id: o.id } })).status).toBe(401);
    expect(seen.opened).toBe(0);
  });

  it('the model cannot read another order through the tools, nor name it in the answer', async () => {
    const { a, o } = await assignedOrder();
    const second = await assignedOrder();
    const foreign = second.o.id;
    const { provider, seen } = scripted([
      ({ customerId }) => ({
        stop: 'tool_use',
        text: '',
        toolCalls: [{ id: 't0', name: 'getCustomerOrder', input: { orderId: foreign, customerId } }],
      }),
      tool('getCustomerOrder'),
      say(`Order ${foreign} is ready.`),
    ]);
    setAiProviderOverride(provider);
    const r = await ask(a.customers[0]!.token, 'Where is my order?', o.id);
    expect(JSON.parse(seen.results[0]!)).toMatchObject({ ok: false });
    expect(r.body.mode).toBe('fallback');
    expect(r.body.fallback_reason).toBe('grounding_unknown_identifier');
    expect(r.body.answer).not.toContain(foreign);
  });
});

describe('AI support: grounding validator', () => {
  it('rejects answers given without any successful tool call, empty answers and invented coordinates', async () => {
    const { a, o } = await assignedOrder();
    const cases: [Step[], string][] = [
      [[say('Your order will arrive in 5 minutes.')], 'grounding_no_successful_tool_call'],
      [[tool('getCustomerOrder'), say('   ')], 'grounding_empty_answer'],
      [[tool('getCustomerOrder'), say('Your rider is at 28.123456, 77.654321.')], 'grounding_unsupported_coordinate'],
    ];
    for (const [steps, reason] of cases) {
      setAiProviderOverride(scripted(steps).provider);
      const r = await ask(a.customers[0]!.token, 'Where is my order?', o.id);
      expect(r.body.mode, reason).toBe('fallback');
      expect(r.body.fallback_reason).toBe(reason);
      expect(r.body.answer).toContain('is ready at the restaurant');
    }
  });

  it('stops runaway tool loops and refusals', async () => {
    const { a, o } = await assignedOrder();
    setAiProviderOverride(scripted([tool('getCustomerOrder', 'getCustomerOrder', 'getCustomerOrder')]).provider);
    expect((await ask(a.customers[0]!.token, 'status?', o.id)).body.fallback_reason).toMatch(
      /^(tool_call_limit|turn_limit)$/,
    );
    setAiProviderOverride(scripted([() => ({ stop: 'refusal', text: '', toolCalls: [] })]).provider);
    expect((await ask(a.customers[0]!.token, 'status?', o.id)).body.fallback_reason).toBe('provider_refusal');
  });
});

/** Routes the SDK's HTTP calls to a handler; other requests are untouched. */
function mockAiHttp(handler: (req: Request, n: number) => Promise<Response> | Response) {
  const real = globalThis.fetch;
  let n = 0;
  const requests: { url: string; headers: Headers; body: any }[] = [];
  vi.spyOn(globalThis, 'fetch').mockImplementation(async (input: RequestInfo | URL, init?: RequestInit) => {
    const req = new Request(input, init);
    if (!req.url.startsWith('https://ai.test/')) return real(input, init);
    const text = await req.clone().text();
    requests.push({ url: req.url, headers: req.headers, body: text ? JSON.parse(text) : null });
    return handler(req, n++);
  });
  return requests;
}
const anthropic = (timeoutMs = 2_000) =>
  new AnthropicProvider({
    apiKey: 'test-key-not-real',
    baseURL: 'https://ai.test',
    model: 'claude-opus-5-5',
    timeoutMs,
  });
const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
const message = (content: unknown[], stop_reason: string) => ({
  id: `msg_${crypto.randomUUID()}`,
  type: 'message',
  role: 'assistant',
  model: 'claude-opus-5-5',
  content,
  stop_reason,
  stop_sequence: null,
  usage: { input_tokens: 10, output_tokens: 5 },
});

describe('AI support: the real Anthropic provider (HTTP mocked)', () => {
  it('runs the tool loop over the Messages API and answers in AI mode', async () => {
    const { a, o } = await assignedOrder();
    const requests = mockAiHttp((req, n) =>
      n === 0
        ? json(
            message(
              [
                {
                  type: 'tool_use',
                  id: 'toolu_1',
                  name: 'getCustomerOrder',
                  input: { orderId: o.id, customerId: a.customers[0]!.id },
                },
              ],
              'tool_use',
            ),
          )
        : json(message([{ type: 'text', text: 'Your order is ready at the restaurant.' }], 'end_turn')),
    );
    setAiProviderOverride(anthropic());
    const r = await ask(a.customers[0]!.token, 'Where is my order?', o.id);
    expect(r.body).toMatchObject({ mode: 'ai', provider: 'anthropic', model: 'claude-opus-5-5' });
    expect(requests).toHaveLength(2);
    expect(requests[0]!.url).toMatch(/^https:\/\/ai\.test\/v1\/messages/);
    // @anthropic-ai/sdk 1.x sends the API key as a bearer credential
    expect(requests[0]!.headers.get('authorization')).toBe('Bearer test-key-not-real');
    expect(requests[0]!.body).toMatchObject({ model: 'claude-opus-5-5', tool_choice: { type: 'auto' } });
    expect(requests[0]!.body.tools.map((t: { name: string }) => t.name)).toEqual([
      'getCustomerOrder',
      'getLatestRiderLocation',
      'getOrderTimeline',
      'classifyDelay',
    ]);
    // the second request returns the real tool result for the model to ground on
    const toolResult = requests[1]!.body.messages.at(-1).content[0];
    expect(toolResult).toMatchObject({ type: 'tool_result', tool_use_id: 'toolu_1', is_error: false });
    expect(JSON.parse(toolResult.content).data.status).toBe('READY');
  });

  it('provider timeout -> deterministic fallback (provider_timeout)', async () => {
    const { a, o } = await assignedOrder();
    mockAiHttp(
      (req) =>
        new Promise<Response>((_, reject) =>
          req.signal.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError'))),
        ),
    );
    setAiProviderOverride(anthropic(300));
    const r = await ask(a.customers[0]!.token, 'Where is my order?', o.id);
    expect(r.status).toBe(200);
    expect(r.body).toMatchObject({ mode: 'fallback', fallback_reason: 'provider_timeout', grounded: true });
    expect(r.body.answer).toContain('is ready at the restaurant');
  });

  it('a provider that never answers is cut off by the response deadline', async () => {
    const { a, o } = await assignedOrder();
    setAiDeadlineOverride(300);
    setAiProviderOverride({
      name: 'stuck',
      model: 'stuck-1',
      open: () => ({ start: () => new Promise<never>(() => {}), continueWith: () => new Promise<never>(() => {}) }),
    });
    const t = Date.now();
    const r = await ask(a.customers[0]!.token, 'Where is my order?', o.id);
    expect(Date.now() - t).toBeLessThan(5_000);
    expect(r.body).toMatchObject({ mode: 'fallback', fallback_reason: 'provider_timeout' });
  });

  it('provider unavailable (overloaded, 5xx or unreachable) -> provider_unavailable', async () => {
    const { a, o } = await assignedOrder();
    for (const respond of [
      () => json({ type: 'error', error: { type: 'overloaded_error', message: 'Overloaded' } }, 529),
      () => json({ type: 'error', error: { type: 'api_error', message: 'boom' } }, 503),
      () => Promise.reject(new TypeError('network connection lost')),
    ]) {
      vi.restoreAllMocks();
      mockAiHttp(respond);
      setAiProviderOverride(anthropic());
      const r = await ask(a.customers[0]!.token, 'Where is my order?', o.id);
      expect(r.status).toBe(200);
      expect(r.body).toMatchObject({ mode: 'fallback', fallback_reason: 'provider_unavailable' });
    }
  });

  it('a rejected key -> provider_rejected; the key never appears in the response', async () => {
    const { a, o } = await assignedOrder();
    mockAiHttp(() =>
      json({ type: 'error', error: { type: 'authentication_error', message: 'invalid x-api-key' } }, 401),
    );
    setAiProviderOverride(anthropic());
    const r = await ask(a.customers[0]!.token, 'Where is my order?', o.id);
    expect(r.body).toMatchObject({ mode: 'fallback', fallback_reason: 'provider_rejected' });
    expect(JSON.stringify(r.body)).not.toContain('test-key-not-real');
  });

  it('an invalid API response -> provider_invalid_response', async () => {
    const { a, o } = await assignedOrder();
    mockAiHttp(
      () => new Response('<html>not json</html>', { status: 200, headers: { 'content-type': 'application/json' } }),
    );
    setAiProviderOverride(anthropic());
    const r = await ask(a.customers[0]!.token, 'Where is my order?', o.id);
    expect(r.body).toMatchObject({ mode: 'fallback', fallback_reason: 'provider_invalid_response' });

    // an OpenAI-compatible endpoint answering without choices
    vi.restoreAllMocks();
    mockAiHttp(() => json({ object: 'chat.completion' }));
    setAiProviderOverride(
      new OpenAiProvider({ apiKey: 'k', baseURL: 'https://ai.test/v1', model: 'm', timeoutMs: 2_000 }),
    );
    const r2 = await ask(a.customers[0]!.token, 'Where is my order?', o.id);
    expect(r2.body).toMatchObject({ mode: 'fallback', fallback_reason: 'provider_invalid_response' });
  });

  it('classifies provider errors without echoing their messages', () => {
    expect(providerFailureReason(Object.assign(new Error('x'), { name: 'APIConnectionTimeoutError' }))).toBe(
      'provider_timeout',
    );
    expect(providerFailureReason(Object.assign(new Error('x'), { status: 429 }))).toBe('provider_unavailable');
    expect(providerFailureReason(Object.assign(new Error('x'), { status: 400 }))).toBe('provider_rejected');
    expect(providerFailureReason(new Error('AI provider HTTP 502'))).toBe('provider_unavailable');
    expect(providerFailureReason(new SyntaxError('Unexpected token <'))).toBe('provider_invalid_response');
  });
});

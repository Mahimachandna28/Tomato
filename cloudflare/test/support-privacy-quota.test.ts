// AI support on the Gemini free tier: nothing personal or internal reaches the provider,
// 429s start a shared cooldown, and a model-call budget keeps usage under the free tier.
// Gemini's HTTP API is mocked: no real model is called.
import { afterEach, describe, expect, it, vi } from 'vitest';
import { OpenAiProvider } from '../../src/modules/support/providers/openai.provider';
import { knownPersonalTerms, redactQuestion, setAiProviderOverride } from '../src/support/service';
import { DAY_QUOTA_COOLDOWN_MS, providerDay, setAiBudgetOverride } from '../src/support/quota';
import { actors, call, db, NEAR, parkAllRiders, place, readyOrder, waitForOffer } from './helpers';

const GEMINI = 'https://generativelanguage.googleapis.com/v1beta/openai';
const UUID = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i;

afterEach(async () => {
  setAiProviderOverride(undefined);
  setAiBudgetOverride(undefined);
  vi.restoreAllMocks();
  await db().prepare("DELETE FROM rate_limit_windows WHERE key LIKE 'ai_%'").run();
});

const json = (body: unknown, status = 200, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json', ...headers } });
const completion = (message: Record<string, unknown>, finish_reason = 'stop') =>
  json({ object: 'chat.completion', choices: [{ index: 0, message, finish_reason }] });
const toolTurn = (...names: string[]) =>
  completion(
    {
      role: 'assistant',
      content: null,
      tool_calls: names.map((name, i) => ({
        id: `c${i}`,
        type: 'function',
        function: { name, arguments: JSON.stringify({ orderId: 'current-order', customerId: 'current-customer' }) },
      })),
    },
    'tool_calls',
  );
const tooMany = (details: unknown[] = [], headers: Record<string, string> = {}) =>
  json(
    [{ error: { code: 429, message: 'You exceeded your current quota.', status: 'RESOURCE_EXHAUSTED', details } }],
    429,
    headers,
  );

function mockGemini(handler: (n: number) => Response | Promise<Response>) {
  const real = globalThis.fetch;
  let n = 0;
  const bodies: string[] = [];
  vi.spyOn(globalThis, 'fetch').mockImplementation(async (input: RequestInfo | URL, init?: RequestInit) => {
    const req = new Request(input, init);
    if (!req.url.startsWith(GEMINI)) return real(input, init);
    bodies.push(await req.clone().text());
    return handler(n++);
  });
  return bodies;
}
const gemini = () =>
  new OpenAiProvider({ name: 'gemini', apiKey: 'test-key-not-real', baseURL: GEMINI, model: 'm', timeoutMs: 2_000 });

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
const ask = (token: string, question: string, orderId: string) =>
  call('POST', '/api/support/ask', { token, body: { question, order_id: orderId } });

describe('AI support privacy: what the provider may see', () => {
  it('masks the order’s known personal values and anything that looks like contact or address details', () => {
    const known = knownPersonalTerms({
      names: ['Asha Verma', 'Ravi Kumar', 'Eval Customer 1'],
      emails: ['asha.v@example.com'],
      phones: ['+91 98450 12345'],
      addresses: ['Flat 12, Lotus Residency, 100 Feet Road, Indiranagar, Bengaluru 560038'],
    });
    const q = redactQuestion(
      'Hi, this is Asha. Ravi called me from 9845012345. Deliver to Lotus Residency, Indiranagar please. ' +
        'Email asha.v@example.com, pin 560038.',
      known,
    );
    expect(q).not.toMatch(/Asha|Ravi|Verma|Kumar|9845012345|Lotus|Indiranagar|asha\.v|560038/i);
    // generic words of an evaluator name are not treated as personal
    expect(redactQuestion('Can customer support help?', known)).toBe('Can customer support help?');

    // patterns, without any known values
    const cases: [string, RegExp][] = [
      ['My name is Priya Nair and my food is late', /Priya|Nair/],
      ['I live at 221B Baker Street, so where is it?', /221B|Baker/],
      ['Flat 4B, 2nd floor. Where is my order?', /4B/],
      ['My address is 14 Church Street, Bengaluru', /14|Church|Bengaluru/],
      ['see https://maps.example.com/abc for my place', /maps\.example/],
      ['order 3f2b1c0e-1111-4222-8333-944445555666 status?', /3f2b1c0e/],
      ['call +91 99887 76655', /99887/],
    ];
    for (const [text, leak] of cases) expect(redactQuestion(text), text).not.toMatch(leak);
    // ordinary questions are untouched, including small numbers
    for (const text of ['Where is my order?', 'Why is my order 20 minutes late?', 'Has the rider picked up my food?'])
      expect(redactQuestion(text)).toBe(text);
    expect(redactQuestion('x'.repeat(2_000)).length).toBe(500);
  });

  it('no names, contact details, address or ids reach Gemini; status and ETA still do', async () => {
    const { a, o, rider } = await assignedOrder();
    const c = a.customers[0]!;
    await db().batch([
      db()
        .prepare("UPDATE users SET name = 'Asha Verma' WHERE id = (SELECT user_id FROM customers WHERE id = ?)")
        .bind(c.id),
      db().prepare("UPDATE customers SET phone = '+91 98450 12345' WHERE id = ?").bind(c.id),
      db()
        .prepare("UPDATE orders SET delivery_address = 'Flat 12, Lotus Residency, Indiranagar' WHERE id = ?")
        .bind(o.id),
      db().prepare("UPDATE riders SET name = 'Ravi Kumar' WHERE id = ?").bind(rider.id),
    ]);
    const email = (await db()
      .prepare('SELECT email FROM users WHERE id = (SELECT user_id FROM customers WHERE id = ?)')
      .bind(c.id)
      .first<{ email: string }>())!.email;
    const bodies = mockGemini((n) =>
      n === 0
        ? toolTurn('getCustomerOrder', 'getLatestRiderLocation', 'getOrderTimeline', 'classifyDelay')
        : completion({
            role: 'assistant',
            content: 'Order current-order is ready at the restaurant and a rider is assigned; the ETA is an estimate.',
          }),
    );
    setAiProviderOverride(gemini());
    const r = await ask(
      c.token,
      `I'm Asha Verma (${email}, 9845012345). Ravi Kumar has not come to Lotus Residency, Indiranagar. Where is my order?`,
      o.id,
    );
    expect(r.status).toBe(200);
    expect(r.body).toMatchObject({ mode: 'ai', grounded: true, order_id: o.id });
    // the alias never reaches the customer
    expect(r.body.answer).toBe(
      'your order is ready at the restaurant and a rider is assigned; the ETA is an estimate.',
    );

    const sent = bodies.join('\n');
    for (const secret of ['Asha', 'Verma', email, '9845012345', '98450 12345', 'Ravi', 'Kumar', 'Lotus', 'Indiranagar'])
      expect(sent, secret).not.toContain(secret);
    expect(sent).not.toMatch(UUID);
    for (const id of [o.id, c.id, rider.id]) expect(sent).not.toContain(id);
    expect(sent).not.toMatch(/"lat"|"lng"|delivery_lat|delivery_lng/);

    // still useful: the model saw the real status, ETA and timeline
    const toolMsgs = (JSON.parse(bodies[1]!).messages as { role: string; content: string }[])
      .filter((m) => m.role === 'tool')
      .map((m) => JSON.parse(m.content));
    expect(toolMsgs[0].data).toMatchObject({ status: 'READY', rider: { assigned: true } });
    expect(toolMsgs[0].data.eta).toHaveProperty('eta_minutes');
    expect(toolMsgs[1].data).toMatchObject({ available: true, heading_to: 'restaurant' });
    expect(toolMsgs[2].data.events.length).toBeGreaterThan(0);
    expect(toolMsgs[3].data).toHaveProperty('is_late');
  });

  it("the model cannot reach another customer's order by id, nor another customer by id", async () => {
    const { a, o } = await assignedOrder();
    const other = await assignedOrder();
    const bodies = mockGemini((n) =>
      n === 0
        ? completion(
            {
              role: 'assistant',
              content: null,
              tool_calls: [
                {
                  id: 'x1',
                  type: 'function',
                  function: {
                    name: 'getCustomerOrder',
                    arguments: JSON.stringify({ orderId: other.o.id, customerId: 'current-customer' }),
                  },
                },
                {
                  id: 'x2',
                  type: 'function',
                  function: {
                    name: 'getCustomerOrder',
                    arguments: JSON.stringify({ orderId: 'current-order', customerId: other.a.customers[0]!.id }),
                  },
                },
              ],
            },
            'tool_calls',
          )
        : completion({ role: 'assistant', content: 'Your order is ready at the restaurant.' }),
    );
    setAiProviderOverride(gemini());
    const r = await ask(a.customers[0]!.token, 'Where is my order?', o.id);
    const results = (JSON.parse(bodies[1]!).messages as { role: string; content: string }[])
      .filter((m) => m.role === 'tool')
      .map((m) => JSON.parse(m.content));
    expect(results).toEqual([
      expect.objectContaining({ ok: false, error: 'ORDER_NOT_FOUND' }),
      expect.objectContaining({ ok: false, error: 'ORDER_NOT_FOUND' }),
    ]);
    // no successful tool call: the answer is not trusted; the fallback answers about this order only
    expect(r.body).toMatchObject({
      mode: 'fallback',
      fallback_reason: 'grounding_no_successful_tool_call',
      order_id: o.id,
    });
    expect(JSON.stringify(r.body)).not.toContain(other.o.id);
  });
});

describe('AI support on the free tier: 429s and the call budget', () => {
  it('a 429 starts a shared cooldown from the provider’s retry hint; meanwhile Gemini is not called', async () => {
    const { a, o } = await assignedOrder();
    const bodies = mockGemini(() =>
      tooMany([{ '@type': 'type.googleapis.com/google.rpc.RetryInfo', retryDelay: '30s' }]),
    );
    setAiProviderOverride(gemini());
    const t = Date.now();
    const first = await ask(a.customers[0]!.token, 'Where is my order?', o.id);
    expect(first.status).toBe(200);
    expect(first.body).toMatchObject({ mode: 'fallback', fallback_reason: 'provider_rate_limited' });
    expect(first.body.answer).toContain('is ready at the restaurant');
    expect(bodies).toHaveLength(1); // a 429 is never retried

    const row = await db()
      .prepare("SELECT MAX(window_start) AS until FROM rate_limit_windows WHERE key = 'ai_cooldown:gemini'")
      .first<{ until: number }>();
    expect(row!.until - t).toBeGreaterThanOrEqual(29_000);
    expect(row!.until - t).toBeLessThan(40_000);

    const second = await ask(a.customers[0]!.token, 'Why is my order late?', o.id);
    expect(second.body).toMatchObject({ mode: 'fallback', fallback_reason: 'ai_quota_cooldown', provider: 'gemini' });
    expect(second.body.answer).toContain('is ready at the restaurant');
    expect(second.body.delay_classification).toHaveProperty('is_late');
    expect(bodies).toHaveLength(1);

    // once the cooldown has passed, Gemini is tried again
    await db().prepare("UPDATE rate_limit_windows SET window_start = ? WHERE key = 'ai_cooldown:gemini'").bind(t).run();
    vi.restoreAllMocks();
    const again = mockGemini((n) =>
      n === 0
        ? toolTurn('getCustomerOrder')
        : completion({ role: 'assistant', content: 'Your order is ready at the restaurant.' }),
    );
    setAiProviderOverride(gemini());
    expect((await ask(a.customers[0]!.token, 'Where is my order?', o.id)).body.mode).toBe('ai');
    expect(again).toHaveLength(2);
  });

  it('a per-day quota 429 (or a Retry-After header) sets the matching cooldown', async () => {
    const { a, o } = await assignedOrder();
    mockGemini(() =>
      tooMany([
        {
          '@type': 'type.googleapis.com/google.rpc.QuotaFailure',
          violations: [{ quotaId: 'GenerateRequestsPerDayPerProjectPerModel-FreeTier' }],
        },
      ]),
    );
    setAiProviderOverride(gemini());
    const t = Date.now();
    expect((await ask(a.customers[0]!.token, 'Where is my order?', o.id)).body.fallback_reason).toBe(
      'provider_rate_limited',
    );
    const day = await db()
      .prepare("SELECT MAX(window_start) AS until FROM rate_limit_windows WHERE key = 'ai_cooldown:gemini'")
      .first<{ until: number }>();
    expect(day!.until - t).toBeGreaterThanOrEqual(DAY_QUOTA_COOLDOWN_MS - 1_000);

    await db().prepare("DELETE FROM rate_limit_windows WHERE key LIKE 'ai_%'").run();
    vi.restoreAllMocks();
    mockGemini(() => tooMany([], { 'retry-after': '12' }));
    setAiProviderOverride(gemini());
    const t2 = Date.now();
    await ask(a.customers[0]!.token, 'Where is my order?', o.id);
    const hdr = await db()
      .prepare("SELECT MAX(window_start) AS until FROM rate_limit_windows WHERE key = 'ai_cooldown:gemini'")
      .first<{ until: number }>();
    expect(hdr!.until - t2).toBeGreaterThanOrEqual(11_000);
    expect(hdr!.until - t2).toBeLessThan(20_000);
  });

  it('the per-minute budget stops calls before the free tier would, with exact counts', async () => {
    const { a, o } = await assignedOrder();
    setAiBudgetOverride({ perMinute: 2, perDay: 100 });
    const bodies = mockGemini((n) =>
      n % 2 === 0
        ? toolTurn('getCustomerOrder')
        : completion({ role: 'assistant', content: 'Your order is ready at the restaurant.' }),
    );
    setAiProviderOverride(gemini());
    expect((await ask(a.customers[0]!.token, 'Where is my order?', o.id)).body.mode).toBe('ai'); // 2 calls
    const r = await ask(a.customers[0]!.token, 'Where is my order?', o.id);
    expect(r.body).toMatchObject({ mode: 'fallback', fallback_reason: 'ai_budget_exhausted' });
    expect(r.body.answer).toContain('is ready at the restaurant');
    expect(bodies).toHaveLength(2);
    const minute = await db()
      .prepare("SELECT SUM(count) AS n FROM rate_limit_windows WHERE key = 'ai_min:gemini'")
      .first<{ n: number }>();
    expect(minute!.n).toBe(2);
  });

  it('the per-day budget can stop a conversation midway; the answer still comes from real data', async () => {
    const { a, o } = await assignedOrder();
    setAiBudgetOverride({ perMinute: 100, perDay: 1 });
    const bodies = mockGemini(() => toolTurn('getCustomerOrder'));
    setAiProviderOverride(gemini());
    const r = await ask(a.customers[0]!.token, 'Where is my order?', o.id);
    expect(r.body).toMatchObject({ mode: 'fallback', fallback_reason: 'ai_budget_exhausted' });
    expect(r.body.answer).toContain('is ready at the restaurant');
    expect(bodies).toHaveLength(1);
    const day = await db()
      .prepare('SELECT count FROM rate_limit_windows WHERE key = ?')
      .bind(`ai_day:gemini:${providerDay(Date.now()).key}`)
      .first<{ count: number }>();
    expect(day!.count).toBe(1);
  });

  it('the provider day follows Pacific time (when the Gemini free-tier quota resets)', () => {
    expect(providerDay(Date.parse('2026-12-25T07:59:00Z')).key).toBe('2026-12-24');
    expect(providerDay(Date.parse('2026-12-25T08:01:00Z')).key).toBe('2026-12-25');
  });
});

import request from 'supertest';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createApp } from '../../src/app';
import { prisma } from '../../src/database/prisma';
import {
  setAiProviderOverride,
  type AiProvider,
  type AssistantTurn,
  type ToolResultMessage,
} from '../../src/modules/support/ai-provider';
import { resetState } from '../helpers/db';
import { createAdmin, createCustomer, createRestaurant, createRider, DELHI } from '../helpers/factories';
import { onlineRider, readyOrder } from '../helpers/flow';

import { placeOrder } from '../helpers/orders';

const app = createApp();

function ask(token: string, body: Record<string, unknown>) {
  return request(app).post('/api/support/ask').set('Authorization', `Bearer ${token}`).send(body);
}

/** Scripted provider: each step sees the tool results of the previous step. */
function scriptedProvider(steps: ((results: ToolResultMessage[]) => AssistantTurn)[]) {
  const seen: { prompt?: string; results: ToolResultMessage[][] } = { results: [] };
  const provider: AiProvider = {
    name: 'scripted',
    model: 'scripted-test',
    open() {
      let i = 0;
      const next = (results: ToolResultMessage[]) => {
        const step = steps[i++];
        if (!step) throw new Error('script exhausted');
        return Promise.resolve(step(results));
      };
      return {
        start: (text) => {
          seen.prompt = text;
          return next([]);
        },
        continueWith: (results) => {
          seen.results.push(results);
          return next(results);
        },
      };
    },
  };
  return { provider, seen };
}

describe('POST /api/support/ask', () => {
  beforeEach(resetState);
  afterEach(() => setAiProviderOverride(undefined));

  it('answers deterministically from real order data when AI is disabled', async () => {
    setAiProviderOverride(null);
    const { orderId, customer } = await readyOrder(app);
    const res = await ask(customer.token, { order_id: orderId, question: 'What is the status of my order?' });
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({
      order_id: orderId,
      mode: 'fallback',
      fallback_reason: 'provider_disabled',
      grounded: true,
    });
    expect(res.body.answer).toContain('Test Restaurant');
    expect(res.body.answer).toContain('is ready at the restaurant');
    expect(res.body.tools_used).toEqual([{ name: 'getCustomerOrder', ok: true }]);
  });

  it('defaults to the customer’s latest order', async () => {
    setAiProviderOverride(null);
    const { orderId, customer } = await readyOrder(app);
    const res = await ask(customer.token, { question: 'status?' });
    expect(res.status).toBe(200);
    expect(res.body.order_id).toBe(orderId);
  });

  it('classifies and stores a delay for lateness questions', async () => {
    setAiProviderOverride(null);
    const { orderId, customer } = await readyOrder(app);
    // Backdate so the order is 20 min past READY with no rider.
    await prisma.$executeRaw`UPDATE orders SET created_at = now() - interval '50 minutes', paid_at = now() - interval '49 minutes',
      accepted_at = now() - interval '48 minutes', ready_at = now() - interval '20 minutes' WHERE id = ${orderId}::uuid`;
    const res = await ask(customer.token, { order_id: orderId, question: 'Why is my order so late?' });
    expect(res.status).toBe(200);
    expect(res.body.delay_classification).toMatchObject({ is_late: true, primary_reason: 'RIDER_ASSIGNMENT_DELAY' });
    expect(res.body.answer).toContain('No rider has been assigned after');
    const stored = await prisma.delayClassification.findMany({ where: { orderId } });
    expect(stored).toHaveLength(1);
    expect(stored[0]).toMatchObject({ isLate: true, primaryReason: 'RIDER_ASSIGNMENT_DELAY', minutesLate: 5 });
  });

  it('reports live rider location only while the order is active', async () => {
    setAiProviderOverride(null);
    const rider = await onlineRider(app);
    const { orderId, customer } = await readyOrder(app);
    await prisma.order.update({ where: { id: orderId }, data: { assignedRiderId: rider.id, assignedAt: new Date() } });
    const live = await ask(customer.token, { order_id: orderId, question: 'Where is my rider?' });
    expect(live.body.answer).toMatch(/last location was reported \d+ seconds ago/);
    expect(live.body.tools_used).toContainEqual({ name: 'getLatestRiderLocation', ok: true });

    await prisma.order.update({ where: { id: orderId }, data: { status: 'DELIVERED', deliveredAt: new Date() } });
    const done = await ask(customer.token, { order_id: orderId, question: 'Where is my rider?' });
    expect(done.body.answer).toContain('no longer shared');
    expect(done.body.answer).not.toMatch(/\d+\.\d{4}/);
  });

  it('rejects another customer’s order and does not leak it', async () => {
    setAiProviderOverride(null);
    const { orderId } = await readyOrder(app);
    const other = await createCustomer();
    const res = await ask(other.token, { order_id: orderId, question: 'status?' });
    expect(res.status).toBe(403);
    expect(res.body).toEqual({
      success: false,
      error: { code: 'FORBIDDEN_OWNERSHIP', message: 'You do not have access to this order' },
    });
  });

  it('validates input and role', async () => {
    const c = await createCustomer();
    const bad = await ask(c.token, { question: '' });
    expect(bad.status).toBe(400);
    expect(bad.body.error.code).toBe('VALIDATION_ERROR');
    const rider = await createRider();
    expect((await ask(rider.token, { question: 'hi' })).status).toBe(403);
    expect((await request(app).post('/api/support/ask').send({ question: 'hi' })).status).toBe(401);
    expect((await ask(c.token, { question: 'where is my order?' })).body.error.code).toBe('ORDER_NOT_FOUND');
  });

  it('runs the model tool loop against real backend tools', async () => {
    const { orderId, customer } = await readyOrder(app);
    const { provider, seen } = scriptedProvider([
      () => ({
        text: '',
        stop: 'tool_use',
        toolCalls: [
          { id: 't1', name: 'getCustomerOrder', input: { orderId, customerId: customer.id } },
          { id: 't2', name: 'classifyDelay', input: { orderId } },
        ],
      }),
      (results) => {
        const order = JSON.parse(results[0]!.content);
        return { text: `Your order is ${order.data.status} and waiting for a rider.`, stop: 'end', toolCalls: [] };
      },
    ]);
    setAiProviderOverride(provider);
    const res = await ask(customer.token, { order_id: orderId, question: 'Any update?' });
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({
      mode: 'ai',
      provider: 'scripted',
      answer: 'Your order is READY and waiting for a rider.',
      tools_used: [
        { name: 'getCustomerOrder', ok: true },
        { name: 'classifyDelay', ok: true },
      ],
    });
    expect(res.body.fallback_reason).toBeUndefined();
    expect(seen.prompt).toContain(orderId);
    expect(JSON.parse(seen.results[0]![0]!.content).data.total).toBe(500);
    expect(await prisma.delayClassification.count({ where: { orderId } })).toBe(1);
  });

  it('tools refuse orders outside the request scope', async () => {
    const mine = await readyOrder(app);
    const theirs = await readyOrder(app);
    const { provider, seen } = scriptedProvider([
      () => ({
        text: '',
        stop: 'tool_use',
        toolCalls: [
          { id: 'x', name: 'getCustomerOrder', input: { orderId: theirs.orderId, customerId: theirs.customer.id } },
        ],
      }),
      () => ({ text: 'Nothing found.', stop: 'end', toolCalls: [] }),
    ]);
    setAiProviderOverride(provider);
    const res = await ask(mine.customer.token, { order_id: mine.orderId, question: 'status?' });
    const toolResult = seen.results[0]![0]!;
    expect(toolResult.isError).toBe(true);
    expect(toolResult.content).not.toContain(theirs.orderId);
    expect(JSON.parse(toolResult.content).error).toBe('ORDER_NOT_FOUND');
    // No successful tool call -> the answer is not grounded -> deterministic fallback.
    expect(res.body).toMatchObject({ mode: 'fallback', fallback_reason: 'grounding_no_successful_tool_call' });
  });

  it('falls back when the model states facts no tool returned', async () => {
    const { orderId, customer } = await readyOrder(app);
    const { provider } = scriptedProvider([
      () => ({
        text: '',
        stop: 'tool_use',
        toolCalls: [{ id: 'a', name: 'getCustomerOrder', input: { orderId, customerId: customer.id } }],
      }),
      () => ({ text: 'Good news, your order is DELIVERED!', stop: 'end', toolCalls: [] }),
    ]);
    setAiProviderOverride(provider);
    const res = await ask(customer.token, { order_id: orderId, question: 'status?' });
    expect(res.body).toMatchObject({ mode: 'fallback', fallback_reason: 'grounding_unsupported_status' });
    expect(res.body.answer).not.toContain('DELIVERED');
    expect(res.body.answer).toContain('is ready at the restaurant');
  });

  it('falls back when the provider errors or refuses', async () => {
    const { orderId, customer } = await readyOrder(app);
    setAiProviderOverride({
      name: 'broken',
      model: 'x',
      open: () => ({
        start: () => Promise.reject(new Error('timeout')),
        continueWith: () => Promise.reject(new Error('x')),
      }),
    });
    const err = await ask(customer.token, { order_id: orderId, question: 'status?' });
    expect(err.body).toMatchObject({ mode: 'fallback', fallback_reason: 'provider_error' });

    setAiProviderOverride(scriptedProvider([() => ({ text: '', stop: 'refusal', toolCalls: [] })]).provider);
    const ref = await ask(customer.token, { order_id: orderId, question: 'status?' });
    expect(ref.body).toMatchObject({ mode: 'fallback', fallback_reason: 'provider_refusal' });
  });

  it('lets admins query any order and list stored delay classifications', async () => {
    setAiProviderOverride(null);
    const admin = await createAdmin();
    const restaurant = await createRestaurant();
    const customer = await createCustomer();
    const created = await placeOrder(app, customer.token, restaurant.id, { total: 300, delivery: DELHI });
    const orderId = created.body.id as string;
    expect((await ask(admin.token, { question: 'late?' })).status).toBe(400);
    const res = await ask(admin.token, { order_id: orderId, question: 'Is this order delayed?' });
    expect(res.status).toBe(200);
    expect(res.body.delay_classification.primary_reason).toBe('NO_DELAY');

    const list = await request(app).get('/api/support/delays').set('Authorization', `Bearer ${admin.token}`);
    expect(list.status).toBe(200);
    expect(list.body.by_reason).toEqual([{ primary_reason: 'NO_DELAY', count: 1 }]);
    expect(list.body.recent[0].order_id).toBe(orderId);
    const forbidden = await request(app).get('/api/support/delays').set('Authorization', `Bearer ${customer.token}`);
    expect(forbidden.status).toBe(403);
  });
});

import { env } from '../../config/env';
import { logger } from '../../config/logger';
import { AppError } from '../../common/errors/app-error';
import type { AuthContext } from '../../common/types/auth';
import { metrics } from '../../common/utils/metrics';
import { prisma } from '../../database/prisma';
import { getAiProvider, type AssistantTurn, type ToolResultMessage } from './ai-provider';
import type { DelayResult } from './delay-classifier';
import { SUPPORT_SYSTEM_PROMPT, userPrompt } from './support.prompt';
import {
  classifyOrderDelay,
  getCustomerOrder,
  getLatestRiderLocation,
  getOrderTimeline,
  runTool,
  TOOL_SPECS,
  type ToolOutput,
  type ToolScope,
} from './tools';

const MAX_MODEL_TURNS = 6;
const MAX_TOOL_CALLS = 12;

export interface AskInput {
  question: string;
  order_id?: string;
}

interface ToolLogEntry {
  name: string;
  ok: boolean;
  output: ToolOutput;
}

export interface SupportAnswer {
  order_id: string;
  answer: string;
  mode: 'ai' | 'fallback';
  provider: string | null;
  model: string | null;
  grounded: true;
  fallback_reason?: string;
  tools_used: { name: string; ok: boolean }[];
  delay_classification: (DelayResult & { id: string }) | null;
}

type Intent = 'delay' | 'location' | 'timeline' | 'status';

export function detectIntent(question: string): Intent {
  const q = question.toLowerCase();
  if (/(late|delay|slow|taking (so )?long|how long|when will|eta|still waiting|waiting|minutes)/.test(q))
    return 'delay';
  if (/(where|rider|driver|location|track|map|near)/.test(q)) return 'location';
  if (/(timeline|history|what happened|events|steps|progress)/.test(q)) return 'timeline';
  return 'status';
}

/** Resolves the order the question is about and enforces ownership. */
async function resolveScope(ctx: AuthContext, orderId?: string): Promise<ToolScope> {
  if (ctx.role === 'customer') {
    if (!ctx.actorId) throw AppError.forbidden();
    if (!orderId) {
      const latest = await prisma.order.findFirst({
        where: { customerId: ctx.actorId },
        orderBy: { createdAt: 'desc' },
        select: { id: true },
      });
      if (!latest) throw AppError.notFound('You have no orders yet', 'ORDER_NOT_FOUND');
      return { orderId: latest.id, customerId: ctx.actorId };
    }
    const o = await prisma.order.findUnique({ where: { id: orderId }, select: { customerId: true } });
    if (!o) throw AppError.notFound('Order not found', 'ORDER_NOT_FOUND');
    if (o.customerId !== ctx.actorId) {
      throw AppError.forbidden('You do not have access to this order', 'FORBIDDEN_OWNERSHIP');
    }
    return { orderId, customerId: ctx.actorId };
  }
  if (ctx.role === 'admin') {
    if (!orderId) throw AppError.validation('order_id is required for admin support queries');
    const o = await prisma.order.findUnique({ where: { id: orderId }, select: { customerId: true } });
    if (!o) throw AppError.notFound('Order not found', 'ORDER_NOT_FOUND');
    return { orderId, customerId: o.customerId };
  }
  throw AppError.forbidden('Only customers and admins can use support');
}

// ---------------------------------------------------------------- grounding

const STATUS_RE = /\b(PLACED|ACCEPTED|READY|PICKED_UP|DELIVERED|CANCELLED)\b/g;
const UUID_RE = /\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi;
const PRECISE_NUMBER_RE = /-?\d{1,3}\.\d{4,}/g;

/**
 * Rejects a model answer that states facts no tool returned: unknown ids,
 * statuses absent from tool data, or coordinates that were never provided.
 * Returns the failure reason, or null when the answer passes.
 */
export function groundingViolation(answer: string, log: ToolLogEntry[], scope: ToolScope): string | null {
  if (!answer.trim()) return 'empty_answer';
  if (answer.length > 2000) return 'answer_too_long';
  const okOutputs = log.filter((l) => l.ok);
  if (okOutputs.length === 0) return 'no_successful_tool_call';
  const evidence = JSON.stringify(okOutputs.map((l) => l.output)) + scope.orderId + scope.customerId;
  for (const id of answer.match(UUID_RE) ?? []) {
    if (!evidence.toLowerCase().includes(id.toLowerCase())) return 'unknown_identifier';
  }
  for (const status of answer.match(STATUS_RE) ?? []) {
    if (!evidence.includes(`"${status}"`)) return 'unsupported_status';
  }
  for (const n of answer.match(PRECISE_NUMBER_RE) ?? []) {
    if (!evidence.includes(n.replace(/0+$/, ''))) return 'unsupported_coordinate';
  }
  return null;
}

// ---------------------------------------------------------- deterministic

function fmtMinutes(seconds: number): string {
  const m = Math.max(1, Math.round(seconds / 60));
  return `${m} minute${m === 1 ? '' : 's'}`;
}

const STATUS_TEXT: Record<string, string> = {
  PLACED: 'has been placed and is waiting for the restaurant to accept it',
  ACCEPTED: 'has been accepted and is being prepared',
  READY: 'is ready at the restaurant',
  PICKED_UP: 'has been picked up and is on its way',
  DELIVERED: 'has been delivered',
  CANCELLED: 'has been cancelled',
};

/** Builds an answer only from tool outputs. Used when no AI provider is usable. */
async function deterministicAnswer(
  scope: ToolScope,
  question: string,
  log: ToolLogEntry[],
): Promise<{ answer: string; classification: (DelayResult & { id: string }) | null }> {
  const call = async <T extends ToolOutput>(name: string, fn: () => Promise<T>): Promise<T> => {
    const output = await fn();
    log.push({ name, ok: output.ok, output });
    return output;
  };
  const input = { orderId: scope.orderId, customerId: scope.customerId };
  const order = await call('getCustomerOrder', () => getCustomerOrder(scope, input));
  if (!order.ok) return { answer: 'I could not find that order for your account.', classification: null };
  const d = order.data as {
    status: string;
    payment_status: string;
    restaurant: { name: string };
    rider: { name: string } | null;
    eta: { eta_seconds: number | null; stage: string } | null;
    cancel_reason: string | null;
  };
  const parts: string[] = [];
  parts.push(`Your order from ${d.restaurant.name} ${STATUS_TEXT[d.status] ?? `is ${d.status}`}.`);
  if (d.status === 'PLACED' && d.payment_status !== 'SUCCEEDED') {
    parts.push(`Payment is ${d.payment_status.toLowerCase()}; the restaurant can accept it once payment succeeds.`);
  }
  if (d.status === 'CANCELLED' && d.cancel_reason) parts.push(`Reason recorded: ${d.cancel_reason}.`);
  if (d.rider && d.status !== 'DELIVERED' && d.status !== 'CANCELLED') parts.push(`Your rider is ${d.rider.name}.`);

  const intent = detectIntent(question);
  let classification: (DelayResult & { id: string }) | null = null;

  if (intent === 'location') {
    const loc = await call('getLatestRiderLocation', () => getLatestRiderLocation(scope, input));
    if (loc.ok) {
      const l = loc.data as {
        available: boolean;
        reason?: string;
        age_seconds?: number;
        stale?: boolean;
        heading_to?: string;
        straight_line_km_to_target?: number;
      };
      if (!l.available) {
        parts.push(
          l.reason === 'order_completed'
            ? 'Live rider location is no longer shared because the order is complete.'
            : l.reason === 'no_rider_assigned'
              ? 'No rider has been assigned yet, so there is no location to show.'
              : 'The rider has not reported a location yet.',
        );
      } else {
        parts.push(
          `The rider's last location was reported ${l.age_seconds} seconds ago, about ${l.straight_line_km_to_target} km (straight line) from the ${l.heading_to}.` +
            (l.stale ? ' That signal is old, so the rider may have lost connectivity.' : ''),
        );
      }
    }
  }

  if (intent === 'timeline') {
    const tl = await call('getOrderTimeline', () => getOrderTimeline(scope, input));
    if (tl.ok) {
      const events = (tl.data.events as { type: string; to_status: string | null; at: string }[]).filter(
        (e) => e.to_status,
      );
      if (events.length > 0) {
        parts.push(
          'Status history: ' + events.map((e) => `${e.to_status} at ${e.at.slice(11, 16)} UTC`).join(', ') + '.',
        );
      }
    }
  }

  if (intent === 'delay') {
    const c = await call('classifyDelay', () => classifyOrderDelay(scope, { orderId: scope.orderId }));
    if (c.ok && c.classification) {
      classification = c.classification;
      const top = c.classification.reasons[0];
      if (c.classification.primary_reason === 'NO_DELAY') {
        parts.push('The order is within its expected timeline.');
      } else if (top && top.code !== 'ORDER_CANCELLED') {
        parts.push(`It is running behind: ${top.detail}`);
      }
    }
  }

  if ((intent === 'delay' || intent === 'status') && d.eta && d.eta.eta_seconds !== null && d.eta.eta_seconds > 0) {
    parts.push(`Estimated arrival in about ${fmtMinutes(d.eta.eta_seconds)} (an estimate, not a guarantee).`);
  }
  return { answer: parts.join(' '), classification };
}

// ------------------------------------------------------------------ AI loop

async function aiAnswer(
  scope: ToolScope,
  question: string,
  log: ToolLogEntry[],
): Promise<{ answer: string; classification: (DelayResult & { id: string }) | null; failure: string | null }> {
  const provider = getAiProvider();
  if (!provider) return { answer: '', classification: null, failure: 'provider_disabled' };
  const convo = provider.open(SUPPORT_SYSTEM_PROMPT, TOOL_SPECS);
  let classification: (DelayResult & { id: string }) | null = null;
  let toolCalls = 0;
  let turn: AssistantTurn = await convo.start(userPrompt(scope.orderId, scope.customerId, question));
  for (let i = 0; i < MAX_MODEL_TURNS; i++) {
    if (turn.stop === 'refusal') return { answer: '', classification, failure: 'provider_refusal' };
    if (turn.stop === 'max_tokens') return { answer: '', classification, failure: 'provider_truncated' };
    if (turn.toolCalls.length === 0) {
      const violation = groundingViolation(turn.text, log, scope);
      return { answer: turn.text, classification, failure: violation ? `grounding_${violation}` : null };
    }
    toolCalls += turn.toolCalls.length;
    if (toolCalls > MAX_TOOL_CALLS) return { answer: '', classification, failure: 'tool_call_limit' };
    const results: ToolResultMessage[] = [];
    for (const callReq of turn.toolCalls) {
      const output = await runTool(scope, callReq.name, callReq.input);
      log.push({ name: callReq.name, ok: output.ok, output });
      if (output.ok && 'classification' in output && output.classification) classification = output.classification;
      const wire: Record<string, unknown> = { ...output };
      delete wire.classification;
      results.push({ id: callReq.id, content: JSON.stringify(wire), isError: !output.ok });
    }
    turn = await convo.continueWith(results);
  }
  return { answer: '', classification, failure: 'turn_limit' };
}

export const supportService = {
  async ask(ctx: AuthContext, input: AskInput): Promise<SupportAnswer> {
    const scope = await resolveScope(ctx, input.order_id);
    const provider = getAiProvider();
    const log: ToolLogEntry[] = [];
    let failure: string | null = 'provider_disabled';
    let answer = '';
    let classification: (DelayResult & { id: string }) | null = null;

    if (provider) {
      try {
        const r = await aiAnswer(scope, input.question, log);
        failure = r.failure;
        answer = r.answer;
        classification = r.classification;
      } catch (err) {
        failure = 'provider_error';
        logger.warn(
          { err: (err as Error).message, provider: provider.name },
          'support AI provider failed; using fallback',
        );
      }
    }

    if (failure) {
      if (provider) logger.info({ reason: failure, orderId: scope.orderId }, 'support answered deterministically');
      log.length = 0;
      const det = await deterministicAnswer(scope, input.question, log);
      answer = det.answer;
      classification = det.classification ?? classification;
    }

    metrics.supportAnswers.inc({ mode: failure ? 'fallback' : 'ai', intent: detectIntent(input.question) });
    return {
      order_id: scope.orderId,
      answer,
      mode: failure ? 'fallback' : 'ai',
      provider: provider?.name ?? null,
      model: provider?.model ?? null,
      grounded: true,
      ...(failure ? { fallback_reason: failure } : {}),
      tools_used: log.map((l) => ({ name: l.name, ok: l.ok })),
      delay_classification: classification,
    };
  },

  /** Admin reporting over stored delay classifications. */
  async delays(query: { reason?: string; limit: number }) {
    const where = query.reason ? { primaryReason: query.reason } : {};
    const [byReason, recent] = await Promise.all([
      prisma.delayClassification.groupBy({
        by: ['primaryReason'],
        _count: { _all: true },
        orderBy: { primaryReason: 'asc' },
      }),
      prisma.delayClassification.findMany({ where, orderBy: { createdAt: 'desc' }, take: query.limit }),
    ]);
    return {
      sla_minutes: env.DELIVERY_SLA_MINUTES,
      by_reason: byReason.map((r) => ({ primary_reason: r.primaryReason, count: r._count._all })),
      recent: recent.map((r) => ({
        id: r.id,
        order_id: r.orderId,
        is_late: r.isLate,
        primary_reason: r.primaryReason,
        minutes_late: r.minutesLate,
        reasons: r.reasons,
        created_at: r.createdAt.toISOString(),
      })),
    };
  },
};

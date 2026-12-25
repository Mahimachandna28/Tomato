import type { AuthContext } from '../../../src/common/types/auth';
import { AnthropicProvider } from '../../../src/modules/support/providers/anthropic.provider';
import { GEMINI_OPENAI_BASE_URL, OpenAiProvider } from '../../../src/modules/support/providers/openai.provider';
import type { AiProvider, AssistantTurn, ToolResultMessage } from '../../../src/modules/support/providers/types';
import type { DelayResult } from '../../../src/modules/support/delay-classifier';
import { SUPPORT_SYSTEM_PROMPT, userPrompt } from '../../../src/modules/support/support.prompt';
import {
  detectIntent,
  fmtMinutes,
  groundingViolation,
  STATUS_TEXT,
  type ToolLogEntry,
} from '../../../src/modules/support/support.logic';
import { TOOL_SPECS, type ToolOutput, type ToolScope } from '../../../src/modules/support/tool-specs';
import type { Config } from '../env';
import { AppError } from '../http/errors';
import { log } from '../lib/log';
import { AiBudgetError, cooldownMs, cooldownUntil, startCooldown, takeAiCall } from './quota';
import { CUSTOMER_ALIAS, ORDER_ALIAS, SupportTools } from './tools';

export const DEFAULT_GEMINI_MODEL = 'gemini-3.5-flash-lite';

/**
 * What a tool result looks like to the external model: only what an answer needs.
 * The full output stays server-side for the grounding check and the fallback.
 * No personal or internal data leaves the server:
 * - no ids of any kind: every `id` / `*_id` field is dropped and any UUID left in a value
 *   is replaced; the order and customer are the fixed references ORDER_ALIAS / CUSTOMER_ALIAS;
 * - no rider name (only that a rider is assigned) and no rider coordinates (distance, age and
 *   direction are enough to say where the rider is);
 * - no free-text cancel reason (only whether one was recorded);
 * - never the customer's name, email, phone or address (the tools do not return them).
 * Status, timestamps, ETA, items, totals and the restaurant's business name stay, so the
 * model can still answer usefully.
 */
export function providerView(name: string, output: Record<string, unknown>): Record<string, unknown> {
  const out = structuredClone(output);
  const data = out.data as Record<string, unknown> | undefined;
  if (!out.ok || !data) return out;
  addLocalTimes(data, Date.now());
  if (name === 'getLatestRiderLocation') {
    delete data.lat;
    delete data.lng;
  }
  if (name === 'getCustomerOrder') {
    if (data.rider) data.rider = { assigned: true };
    if ('cancel_reason' in data) data.cancel_reason = data.cancel_reason ? 'recorded (not shown)' : null;
  }
  stripIdentifiers(out);
  return out;
}

const UUID_ANY_RE = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi;

/** Drops every id field and masks any UUID inside a string, at any depth. */
function stripIdentifiers(node: unknown): void {
  if (!node || typeof node !== 'object') return;
  if (Array.isArray(node)) {
    node.forEach((v, i) => {
      if (typeof v === 'string') node[i] = v.replace(UUID_ANY_RE, '[ref]');
      else stripIdentifiers(v);
    });
    return;
  }
  const obj = node as Record<string, unknown>;
  for (const [k, v] of Object.entries(obj)) {
    if (k === 'id' || k.endsWith('_id')) delete obj[k];
    else if (typeof v === 'string') obj[k] = v.replace(UUID_ANY_RE, '[ref]');
    else stripIdentifiers(v);
  }
}

const ISO_RE = /\b\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:?\d{2})\b/g;
const SUPPORT_TIME_ZONE = 'Asia/Kolkata';

/** "6:44 PM IST", with the date ("6:44 PM IST, 25 Dec") when it is not within 12 hours of now. */
export function localTime(iso: string, nowMs = Date.now()): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  const time = new Intl.DateTimeFormat('en-US', {
    timeZone: SUPPORT_TIME_ZONE,
    hour: 'numeric',
    minute: '2-digit',
    hour12: true,
  }).format(d);
  if (Math.abs(d.getTime() - nowMs) <= 12 * 3_600_000) return `${time} IST`;
  const day = new Intl.DateTimeFormat('en-GB', { timeZone: SUPPORT_TIME_ZONE, day: 'numeric', month: 'short' }).format(
    d,
  );
  return `${time} IST, ${day}`;
}

/** Rewrites any raw ISO timestamp left in a model answer as a local clock time. */
export function humanizeTimes(answer: string, nowMs = Date.now()): string {
  return answer.replace(ISO_RE, (m) => localTime(m, nowMs));
}

/** Adds a readable `<key>_local` next to every ISO timestamp, and minutes until the ETA. */
function addLocalTimes(node: unknown, nowMs: number): void {
  if (!node || typeof node !== 'object') return;
  if (Array.isArray(node)) {
    for (const x of node) addLocalTimes(x, nowMs);
    return;
  }
  const obj = node as Record<string, unknown>;
  for (const [k, v] of Object.entries(obj)) {
    if (typeof v === 'string' && new RegExp(`^${ISO_RE.source}$`).test(v)) obj[`${k}_local`] = localTime(v, nowMs);
    else addLocalTimes(v, nowMs);
  }
  if (typeof obj.eta_seconds === 'number') obj.eta_minutes = Math.max(0, Math.round(obj.eta_seconds / 60));
}

/** Words too generic to mask even when they are part of a name (e.g. "Eval Customer 1"). */
const NAME_STOPWORDS = new Set([
  'customer',
  'rider',
  'restaurant',
  'eval',
  'user',
  'test',
  'admin',
  'order',
  'food',
  'delivery',
  'the',
  'and',
]);
const escapeRe = (t: string) => t.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
export const MAX_QUESTION_CHARS = 500;

/**
 * Personal values of this order that must not reach the provider even if the customer types
 * them: the customer's name, email, phone and delivery address, and the rider's name.
 */
export function knownPersonalTerms(v: {
  names?: (string | null | undefined)[];
  emails?: (string | null | undefined)[];
  phones?: (string | null | undefined)[];
  addresses?: (string | null | undefined)[];
}): string[] {
  const terms = new Set<string>();
  for (const n of v.names ?? []) {
    if (!n?.trim()) continue;
    terms.add(n.trim());
    for (const tok of n.split(/\s+/))
      if (/^\p{L}{3,}$/u.test(tok) && !NAME_STOPWORDS.has(tok.toLowerCase())) terms.add(tok);
  }
  for (const e of v.emails ?? []) if (e?.trim()) terms.add(e.trim());
  for (const p of v.phones ?? []) {
    const digits = (p ?? '').replace(/\D/g, '');
    if (digits.length >= 6) terms.add(digits.slice(-10));
  }
  for (const a of v.addresses ?? []) {
    if (!a?.trim()) continue;
    terms.add(a.trim());
    for (const seg of a.split(/[,\n;]+/)) if (seg.trim().length >= 4) terms.add(seg.trim());
  }
  return [...terms].sort((x, y) => y.length - x.length);
}

/**
 * Removes personal details from the customer's question before it leaves the server:
 * this order's known personal values (see knownPersonalTerms), then anything that looks
 * like an email, URL, phone or other long number, id, self-introduction or street address.
 * The deterministic fallback and intent detection use the original question server-side.
 */
export function redactQuestion(q: string, known: string[] = []): string {
  let s = q.slice(0, MAX_QUESTION_CHARS);
  for (const t of known) {
    s = s.replace(new RegExp(`(?<![\\p{L}\\p{N}])${escapeRe(t)}(?![\\p{L}\\p{N}])`, 'giu'), '[redacted]');
  }
  return s
    .replace(/[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/gi, '[email]')
    .replace(/\bhttps?:\/\/\S+|\bwww\.\S+/gi, '[link]')
    .replace(UUID_ANY_RE, '[ref]')
    .replace(/\+?\d[\d\s().-]{8,}\d/g, '[number]')
    .replace(/\b\d{5,}\b/g, '[number]')
    .replace(/\b(my name is|my name's|this is|call me|i am called|name\s*:)\s+(?:[\p{L}'.-]+\s*){1,4}/giu, '$1 [name] ')
    .replace(
      /\b(address(?:\s+is)?|deliver(?:ed|y)?\s+(?:to|at)|i\s+(?:live|stay)\s+(?:at|in|on)|located\s+at)\s*:?\s+[^.?!\n]{1,120}/gi,
      '$1 [address]',
    )
    .replace(
      /\b(?:flat|house|h\.?\s?no\.?|apt|apartment|plot|door|block|tower|floor|unit)\s*(?:no\.?|number|#)?\s*[\w/-]*\d[\w/-]*/gi,
      '[address]',
    )
    .replace(
      /\b\d+[a-z]?(?:[/-]\d+)?,?\s+(?:[\p{L}.]+\s+){0,4}(?:road|rd|street|st|lane|ln|marg|nagar|colony|sector|avenue|ave|layout|cross|main|enclave|vihar|apartments?|towers?|residency|society)\b\.?/giu,
      '[address]',
    )
    .replace(/[ \t]{2,}/g, ' ')
    .trim();
}

const MAX_MODEL_TURNS = 6;
const MAX_TOOL_CALLS = 12;

/** Whole-conversation budget, so a slow provider cannot hold a support request open. */
let deadlineOverrideMs: number | undefined;
export function setAiDeadlineOverride(ms: number | undefined): void {
  deadlineOverrideMs = ms;
}
const aiDeadlineMs = (conf: Config) => deadlineOverrideMs ?? Math.max(5_000, conf.aiTimeoutMs * 2);

class AiDeadlineError extends Error {
  constructor() {
    super('AI provider exceeded the support response deadline');
    this.name = 'AiDeadlineError';
  }
}

/**
 * For a request the provider refused as malformed (400/404/413/422), its error type and
 * message describe the request shape and are needed to fix it. Auth failures (401/403)
 * are never detailed.
 */
function requestProblem(err: unknown): Record<string, string> {
  const e = err as { status?: unknown; error?: { error?: { type?: unknown; message?: unknown } } };
  // Never 401/403: authentication errors stay undetailed.
  if (typeof e?.status !== 'number' || !([400, 404, 413, 422, 429].includes(e.status) || e.status >= 500)) return {};
  const body = e.error?.error;
  return {
    provider_error_type: String(body?.type ?? ''),
    provider_error: String(body?.message ?? '').slice(0, 300),
  };
}

/** Maps a provider exception to a stable, secret-free fallback reason. */
export function providerFailureReason(err: unknown): string {
  const e = err as { name?: string; status?: unknown; message?: string };
  const name = e?.name ?? '';
  if (err instanceof AiDeadlineError || /timeout|timedout|aborterror/i.test(name)) return 'provider_timeout';
  if (err instanceof AiBudgetError) return 'ai_budget_exhausted';
  if (typeof e?.status === 'number') {
    if (e.status === 429) return 'provider_rate_limited';
    if (e.status >= 500) return 'provider_unavailable';
    return 'provider_rejected'; // 4xx: bad key, bad model, bad request
  }
  if (/connection/i.test(name)) return 'provider_unavailable';
  const httpStatus = /AI provider HTTP (\d{3})/.exec(e?.message ?? '')?.[1];
  if (httpStatus) {
    if (Number(httpStatus) === 429) return 'provider_rate_limited';
    return Number(httpStatus) >= 500 ? 'provider_unavailable' : 'provider_rejected';
  }
  return 'provider_invalid_response';
}

type Classification = (DelayResult & { id: string }) | null;

/** Tests inject a scripted provider. */
let override: AiProvider | null | undefined;
export function setAiProviderOverride(p: AiProvider | null | undefined): void {
  override = p;
}

export function getAiProvider(conf: Config): AiProvider | null {
  if (override !== undefined) return override;
  if (conf.aiProvider === 'anthropic' && conf.aiApiKey) {
    return new AnthropicProvider({
      apiKey: conf.aiApiKey,
      baseURL: conf.aiBaseUrl,
      model: conf.aiModel,
      timeoutMs: conf.aiTimeoutMs,
    });
  }
  if (conf.aiProvider === 'openai' && conf.aiApiKey && conf.aiModel) {
    return new OpenAiProvider({
      apiKey: conf.aiApiKey,
      baseURL: conf.aiBaseUrl,
      model: conf.aiModel,
      timeoutMs: conf.aiTimeoutMs,
    });
  }
  if (conf.aiProvider === 'gemini' && conf.aiApiKey) {
    // Google Gemini through its OpenAI-compatible endpoint.
    return new OpenAiProvider({
      name: 'gemini',
      apiKey: conf.aiApiKey,
      baseURL: conf.aiBaseUrl ?? GEMINI_OPENAI_BASE_URL,
      model: conf.aiModel ?? DEFAULT_GEMINI_MODEL,
      timeoutMs: conf.aiTimeoutMs,
    });
  }
  return null; // no key configured: deterministic answers from real data
}

async function resolveScope(db: D1Database, ctx: AuthContext, orderId?: string): Promise<ToolScope> {
  if (ctx.role === 'customer') {
    if (!ctx.actorId) throw AppError.forbidden();
    if (!orderId) {
      const latest = await db
        .prepare('SELECT id FROM orders WHERE customer_id = ? ORDER BY created_at DESC LIMIT 1')
        .bind(ctx.actorId)
        .first<{ id: string }>();
      if (!latest) throw AppError.notFound('You have no orders yet', 'ORDER_NOT_FOUND');
      return { orderId: latest.id, customerId: ctx.actorId };
    }
    const o = await db
      .prepare('SELECT customer_id FROM orders WHERE id = ?')
      .bind(orderId)
      .first<{ customer_id: string }>();
    if (!o) throw AppError.notFound('Order not found', 'ORDER_NOT_FOUND');
    if (o.customer_id !== ctx.actorId)
      throw AppError.forbidden('You do not have access to this order', 'FORBIDDEN_OWNERSHIP');
    return { orderId, customerId: ctx.actorId };
  }
  if (ctx.role === 'admin') {
    if (!orderId) throw AppError.validation('order_id is required for admin support queries');
    const o = await db
      .prepare('SELECT customer_id FROM orders WHERE id = ?')
      .bind(orderId)
      .first<{ customer_id: string }>();
    if (!o) throw AppError.notFound('Order not found', 'ORDER_NOT_FOUND');
    return { orderId, customerId: o.customer_id };
  }
  throw AppError.forbidden('Only customers and admins can use support');
}

/** Deterministic answer built only from tool outputs (same wording as the Node service). */
async function deterministicAnswer(
  tools: SupportTools,
  scope: ToolScope,
  question: string,
  logEntries: ToolLogEntry[],
) {
  const call = async <T extends ToolOutput>(name: string, fn: () => Promise<T>): Promise<T> => {
    const output = await fn();
    logEntries.push({ name, ok: output.ok, output });
    return output;
  };
  const input = { orderId: scope.orderId, customerId: scope.customerId };
  const order = await call('getCustomerOrder', () => tools.getCustomerOrder(input));
  if (!order.ok)
    return { answer: 'I could not find that order for your account.', classification: null as Classification };
  const d = order.data as {
    status: string;
    payment_status: string;
    restaurant: { name: string };
    rider: { name: string } | null;
    eta: { eta_seconds: number | null } | null;
    cancel_reason: string | null;
  };
  const parts: string[] = [`Your order from ${d.restaurant.name} ${STATUS_TEXT[d.status] ?? `is ${d.status}`}.`];
  if (d.status === 'PLACED' && d.payment_status !== 'SUCCEEDED') {
    parts.push(`Payment is ${d.payment_status.toLowerCase()}; the restaurant can accept it once payment succeeds.`);
  }
  if (d.status === 'CANCELLED' && d.cancel_reason) parts.push(`Reason recorded: ${d.cancel_reason}.`);
  if (d.rider && d.status !== 'DELIVERED' && d.status !== 'CANCELLED') parts.push(`Your rider is ${d.rider.name}.`);

  const intent = detectIntent(question);
  let classification: Classification = null;
  if (intent === 'location') {
    const loc = await call('getLatestRiderLocation', () => tools.getLatestRiderLocation(input));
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
    const tl = await call('getOrderTimeline', () => tools.getOrderTimeline(input));
    if (tl.ok) {
      const events = (tl.data.events as { to_status: string | null; at: string }[]).filter((e) => e.to_status);
      if (events.length > 0)
        parts.push(
          'Status history: ' + events.map((e) => `${e.to_status} at ${e.at.slice(11, 16)} UTC`).join(', ') + '.',
        );
    }
  }
  if (intent === 'delay') {
    const c = await call('classifyDelay', () => tools.classifyDelay({ orderId: scope.orderId }));
    if (c.ok && c.classification) {
      classification = c.classification;
      const top = c.classification.reasons[0];
      if (c.classification.primary_reason === 'NO_DELAY') parts.push('The order is within its expected timeline.');
      else if (top && top.code !== 'ORDER_CANCELLED') parts.push(`It is running behind: ${top.detail}`);
    }
  }
  if ((intent === 'delay' || intent === 'status') && d.eta && d.eta.eta_seconds !== null && d.eta.eta_seconds > 0) {
    parts.push(`Estimated arrival in about ${fmtMinutes(d.eta.eta_seconds)} (an estimate, not a guarantee).`);
  }
  return { answer: parts.join(' '), classification };
}

/** The model refers to the order and customer by their aliases; answers say "your order". */
function unalias(answer: string): string {
  return answer
    .replace(new RegExp(`\\b(?:order\\s+)?${ORDER_ALIAS}\\b`, 'gi'), 'your order')
    .replace(new RegExp(`\\b${CUSTOMER_ALIAS}\\b`, 'gi'), 'you');
}

async function aiAnswer(
  provider: AiProvider,
  tools: SupportTools,
  scope: ToolScope,
  question: string,
  logEntries: ToolLogEntry[],
  spend: () => Promise<void>,
) {
  const convo = provider.open(SUPPORT_SYSTEM_PROMPT, TOOL_SPECS);
  let classification: Classification = null;
  let toolCalls = 0;
  await spend();
  let turn: AssistantTurn = await convo.start(userPrompt(ORDER_ALIAS, CUSTOMER_ALIAS, question));
  for (let i = 0; i < MAX_MODEL_TURNS; i++) {
    if (turn.stop === 'refusal') return { answer: '', classification, failure: 'provider_refusal' };
    if (turn.stop === 'max_tokens') return { answer: '', classification, failure: 'provider_truncated' };
    if (turn.toolCalls.length === 0) {
      const violation = groundingViolation(turn.text, logEntries, scope);
      // Times are rewritten only after the grounding check has passed on the model's own text.
      return {
        answer: violation ? turn.text : unalias(humanizeTimes(turn.text)),
        classification,
        failure: violation ? `grounding_${violation}` : null,
      };
    }
    toolCalls += turn.toolCalls.length;
    if (toolCalls > MAX_TOOL_CALLS) return { answer: '', classification, failure: 'tool_call_limit' };
    const results: ToolResultMessage[] = [];
    for (const req of turn.toolCalls) {
      const output = await tools.run(req.name, req.input);
      logEntries.push({ name: req.name, ok: output.ok, output });
      if (output.ok && 'classification' in output && output.classification) classification = output.classification;
      const wire = providerView(req.name, output as unknown as Record<string, unknown>);
      delete wire.classification;
      results.push({ id: req.id, content: JSON.stringify(wire), isError: !output.ok });
    }
    await spend();
    turn = await convo.continueWith(results);
  }
  return { answer: '', classification, failure: 'turn_limit' };
}

/** This order's personal values, so they can be masked if the customer types them. */
async function personalTerms(db: D1Database, scope: ToolScope): Promise<string[]> {
  const row = await db
    .prepare(
      `SELECT u.name AS customer_name, u.email, c.phone, o.delivery_address, rd.name AS rider_name
         FROM orders o JOIN customers c ON c.id = o.customer_id JOIN users u ON u.id = c.user_id
         LEFT JOIN riders rd ON rd.id = o.assigned_rider_id
        WHERE o.id = ? AND o.customer_id = ?`,
    )
    .bind(scope.orderId, scope.customerId)
    .first<{
      customer_name: string | null;
      email: string | null;
      phone: string | null;
      delivery_address: string | null;
      rider_name: string | null;
    }>();
  if (!row) return [];
  return knownPersonalTerms({
    names: [row.customer_name, row.rider_name],
    emails: [row.email],
    phones: [row.phone],
    addresses: [row.delivery_address],
  });
}

export async function askSupport(
  db: D1Database,
  conf: Config,
  ctx: AuthContext,
  input: { question: string; order_id?: string },
) {
  const scope = await resolveScope(db, ctx, input.order_id);
  const tools = new SupportTools(db, conf, scope);
  const provider = getAiProvider(conf);
  const entries: ToolLogEntry[] = [];
  let failure: string | null = 'provider_disabled';
  let answer = '';
  let classification: Classification = null;
  const until = provider ? await cooldownUntil(db, provider.name) : null;
  if (provider && until !== null) {
    // A recent 429: answer at once instead of spending latency on a call that would fail.
    failure = 'ai_quota_cooldown';
    log('info', 'support answered by fallback', {
      reason: failure,
      retry_in_s: Math.ceil((until - Date.now()) / 1000),
    });
  } else if (provider) {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const question = redactQuestion(input.question, await personalTerms(db, scope));
      const spend = () => takeAiCall(db, conf, provider.name);
      const deadline = new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new AiDeadlineError()), aiDeadlineMs(conf));
      });
      const r = await Promise.race([aiAnswer(provider, tools, scope, question, entries, spend), deadline]);
      failure = r.failure;
      answer = r.answer;
      classification = r.classification;
    } catch (err) {
      failure = providerFailureReason(err);
      if (failure === 'provider_rate_limited') {
        const ms = cooldownMs(err as { retryAfterMs?: number | null; quotaScope?: string | null });
        await startCooldown(db, provider.name, ms).catch(() => undefined);
        log('warn', 'AI provider rate limited; cooling down', {
          provider: provider.name,
          cooldown_s: Math.round(ms / 1000),
          quota_scope: (err as { quotaScope?: string | null }).quotaScope ?? null,
        });
      }
      // Error class and HTTP status only: provider messages can echo request details.
      log('warn', 'support AI provider failed; using fallback', {
        provider: provider.name,
        reason: failure,
        err_name: (err as Error)?.name,
        status: (err as { status?: unknown })?.status ?? null,
        ...requestProblem(err),
      });
    } finally {
      clearTimeout(timer);
    }
    if (failure) log('info', 'support answered by fallback', { reason: failure });
  }
  if (failure) {
    entries.length = 0;
    const det = await deterministicAnswer(tools, scope, input.question, entries);
    answer = det.answer;
    classification = det.classification ?? classification;
  }
  return {
    order_id: scope.orderId,
    answer,
    mode: failure ? 'fallback' : 'ai',
    provider: provider?.name ?? null,
    model: provider?.model ?? null,
    grounded: true,
    ...(failure ? { fallback_reason: failure } : {}),
    tools_used: entries.map((l) => ({ name: l.name, ok: l.ok })),
    delay_classification: classification,
  };
}

export async function delayReport(db: D1Database, conf: Config, q: { reason?: string; limit: number }) {
  const [byReason, recent] = await db.batch([
    db.prepare(
      'SELECT primary_reason, count(*) AS count FROM delay_classifications GROUP BY primary_reason ORDER BY primary_reason',
    ),
    db
      .prepare(
        `SELECT * FROM delay_classifications ${q.reason ? 'WHERE primary_reason = ?' : ''} ORDER BY created_at DESC LIMIT ?`,
      )
      .bind(...(q.reason ? [q.reason, q.limit] : [q.limit])),
  ]);
  return {
    sla_minutes: conf.deliverySlaMinutes,
    by_reason: byReason!.results,
    recent: (
      recent!.results as {
        id: string;
        order_id: string;
        is_late: number;
        primary_reason: string;
        minutes_late: number;
        reasons: string;
        created_at: number;
      }[]
    ).map((r) => ({
      id: r.id,
      order_id: r.order_id,
      is_late: r.is_late === 1,
      primary_reason: r.primary_reason,
      minutes_late: r.minutes_late,
      reasons: JSON.parse(r.reasons) as unknown,
      created_at: new Date(r.created_at).toISOString(),
    })),
  };
}

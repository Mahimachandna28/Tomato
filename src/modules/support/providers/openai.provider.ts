import type { ToolSpec } from '../tool-specs';
import type { AiProvider, AssistantTurn, Conversation, ToolResultMessage } from './types';

/**
 * OpenAI-compatible Chat Completions provider (AI_PROVIDER=openai, and
 * AI_PROVIDER=gemini through Google's OpenAI-compatible endpoint). Kept
 * dependency-free (fetch) so the default build does not pull another SDK.
 *
 * Compatibility notes:
 * - Assistant tool calls are sent back exactly as received, so provider
 *   extensions survive (Gemini's `extra_content.google.thought_signature`,
 *   which newer Gemini models require on follow-up turns).
 * - A tool call without an id gets a local one, used for both the assistant
 *   message and the matching `tool` message.
 * - An HTTP 503 (model overloaded) is retried once after a short pause.
 * - Errors carry the HTTP status and the provider's error type/message (never
 *   the request or the key), whether the body is an object or Gemini's array.
 */
interface WireToolCall {
  id?: string;
  type?: 'function';
  function: { name: string; arguments: string };
  [extension: string]: unknown;
}
interface ChatMessage {
  role: 'system' | 'user' | 'assistant' | 'tool';
  content: string | null;
  tool_calls?: WireToolCall[];
  tool_call_id?: string;
}

export const GEMINI_OPENAI_BASE_URL = 'https://generativelanguage.googleapis.com/v1beta/openai';

export interface OpenAiProviderOptions {
  apiKey: string;
  baseURL?: string;
  model: string;
  timeoutMs: number;
  /** Reported as `provider` in support responses (default "openai"). */
  name?: string;
  /** Wait before the single retry of an HTTP 503 (default 1000 ms). */
  retryDelayMs?: number;
}

/** HTTP failure from the provider; `error` mirrors the Anthropic SDK's shape for logging. */
export class ProviderHttpError extends Error {
  readonly status: number;
  readonly error: { error: { type: string; message: string } };
  /** For 429/503: how long the provider asked us to wait (Retry-After or Google RetryInfo). */
  readonly retryAfterMs: number | null;
  /** For 429: 'day' when a per-day quota was exhausted, 'minute' for a per-minute one. */
  readonly quotaScope: 'day' | 'minute' | null;
  constructor(
    status: number,
    type: string,
    message: string,
    retryAfterMs: number | null = null,
    quotaScope: 'day' | 'minute' | null = null,
  ) {
    super(`AI provider HTTP ${status}`);
    this.name = 'ProviderHttpError';
    this.status = status;
    this.error = { error: { type, message } };
    this.retryAfterMs = retryAfterMs;
    this.quotaScope = quotaScope;
  }
}

/** "37s", "1.5s" or "37.2" seconds -> milliseconds. */
function seconds(v: unknown): number | null {
  const m = /^\s*(\d+(?:\.\d+)?)\s*s?\s*$/.exec(String(v ?? ''));
  return m ? Math.round(Number(m[1]) * 1000) : null;
}

async function httpError(res: Response): Promise<ProviderHttpError> {
  let type = '';
  let message = '';
  let retryAfterMs = seconds(res.headers.get('retry-after'));
  let quotaScope: 'day' | 'minute' | null = null;
  try {
    const raw: unknown = await res.json();
    const body = (Array.isArray(raw) ? raw[0] : raw) as {
      error?: { type?: unknown; status?: unknown; code?: unknown; message?: unknown; details?: unknown };
    };
    type = String(body?.error?.type ?? body?.error?.status ?? body?.error?.code ?? '');
    message = String(body?.error?.message ?? '');
    // Google: details[] carries RetryInfo { retryDelay: "37s" } and QuotaFailure { violations[].quotaId }.
    const details = Array.isArray(body?.error?.details) ? (body.error.details as Record<string, unknown>[]) : [];
    for (const d of details) {
      if (retryAfterMs === null && d?.retryDelay !== undefined) retryAfterMs = seconds(d.retryDelay);
      const ids = Array.isArray(d?.violations)
        ? (d.violations as { quotaId?: unknown }[]).map((v) => String(v?.quotaId ?? ''))
        : [];
      if (ids.some((id) => /perday/i.test(id))) quotaScope = 'day';
      else if (ids.some((id) => /perminute/i.test(id)) && quotaScope === null) quotaScope = 'minute';
    }
    if (retryAfterMs === null) {
      const m = /retry in (\d+(?:\.\d+)?)\s*s/i.exec(message);
      if (m) retryAfterMs = Math.round(Number(m[1]) * 1000);
    }
    if (quotaScope === null && res.status === 429 && /per ?day|daily/i.test(message)) quotaScope = 'day';
  } catch {
    // not JSON: status alone
  }
  return new ProviderHttpError(res.status, type, message.slice(0, 500), retryAfterMs, quotaScope);
}

export class OpenAiProvider implements AiProvider {
  readonly name: string;
  readonly model: string;

  constructor(private readonly opts: OpenAiProviderOptions) {
    this.model = opts.model;
    this.name = opts.name ?? 'openai';
  }

  open(system: string, tools: ToolSpec[]): Conversation {
    const messages: ChatMessage[] = [{ role: 'system', content: system }];
    const fnTools = tools.map((t) => ({
      type: 'function',
      function: { name: t.name, description: t.description, parameters: t.input_schema },
    }));
    const base = (this.opts.baseURL ?? 'https://api.openai.com/v1').replace(/\/$/, '');
    let localIds = 0;

    const send = async (): Promise<AssistantTurn> => {
      const request = () =>
        fetch(`${base}/chat/completions`, {
          method: 'POST',
          headers: { 'content-type': 'application/json', authorization: `Bearer ${this.opts.apiKey}` },
          body: JSON.stringify({ model: this.model, messages, tools: fnTools, tool_choice: 'auto' }),
          signal: AbortSignal.timeout(this.opts.timeoutMs),
        });
      let res = await request();
      if (res.status === 503) {
        // One retry for a temporarily overloaded model; the caller's deadline still bounds the total.
        await res.body?.cancel();
        await new Promise((r) => setTimeout(r, this.opts.retryDelayMs ?? 1_000));
        res = await request();
      }
      if (!res.ok) throw await httpError(res);
      const body = (await res.json()) as {
        choices?: { finish_reason?: string; message?: ChatMessage }[];
      };
      const choice = body?.choices?.[0];
      const msg = choice?.message;
      if (!msg || typeof msg !== 'object') throw new Error('AI provider returned no message');
      const wireCalls = Array.isArray(msg.tool_calls) ? msg.tool_calls : [];
      for (const c of wireCalls) {
        if (!c || typeof c.function?.name !== 'string') throw new Error('AI provider returned a malformed tool call');
        if (!c.id) c.id = `call_local_${++localIds}`;
        if (!c.type) c.type = 'function';
      }
      if (msg.content !== null && msg.content !== undefined && typeof msg.content !== 'string') {
        throw new Error('AI provider returned non-text content');
      }
      messages.push({
        role: 'assistant',
        content: msg.content ?? null,
        ...(wireCalls.length > 0 ? { tool_calls: wireCalls } : {}),
      });
      const toolCalls = wireCalls.map((c) => {
        let input: unknown = {};
        try {
          input = JSON.parse(c.function.arguments || '{}');
        } catch {
          input = { __invalid_json: true };
        }
        return { id: c.id!, name: c.function.name, input };
      });
      const fr = choice?.finish_reason;
      const stop: AssistantTurn['stop'] =
        toolCalls.length > 0
          ? 'tool_use'
          : fr === 'stop'
            ? 'end'
            : fr === 'length'
              ? 'max_tokens'
              : fr === 'content_filter'
                ? 'refusal'
                : 'other';
      return { text: (msg.content ?? '').trim(), toolCalls, stop };
    };

    return {
      start: async (userText: string) => {
        messages.push({ role: 'user', content: userText });
        return send();
      },
      continueWith: async (results: ToolResultMessage[]) => {
        for (const r of results) messages.push({ role: 'tool', tool_call_id: r.id, content: r.content });
        return send();
      },
    };
  }
}

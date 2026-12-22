import type { ToolSpec } from '../tool-specs';
import type { AiProvider, AssistantTurn, Conversation, ToolResultMessage } from './types';

/**
 * OpenAI-compatible Chat Completions provider (AI_PROVIDER=openai). Kept
 * dependency-free (fetch) so the default build does not pull another SDK.
 */
interface ChatMessage {
  role: 'system' | 'user' | 'assistant' | 'tool';
  content: string | null;
  tool_calls?: { id: string; type: 'function'; function: { name: string; arguments: string } }[];
  tool_call_id?: string;
}

export interface OpenAiProviderOptions {
  apiKey: string;
  baseURL?: string;
  model: string;
  timeoutMs: number;
}

export class OpenAiProvider implements AiProvider {
  readonly name = 'openai';
  readonly model: string;

  constructor(private readonly opts: OpenAiProviderOptions) {
    this.model = opts.model;
  }

  open(system: string, tools: ToolSpec[]): Conversation {
    const messages: ChatMessage[] = [{ role: 'system', content: system }];
    const fnTools = tools.map((t) => ({
      type: 'function',
      function: { name: t.name, description: t.description, parameters: t.input_schema },
    }));
    const base = (this.opts.baseURL ?? 'https://api.openai.com/v1').replace(/\/$/, '');

    const send = async (): Promise<AssistantTurn> => {
      const res = await fetch(`${base}/chat/completions`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${this.opts.apiKey}` },
        body: JSON.stringify({ model: this.model, messages, tools: fnTools, tool_choice: 'auto' }),
        signal: AbortSignal.timeout(this.opts.timeoutMs),
      });
      if (!res.ok) throw new Error(`AI provider HTTP ${res.status}`);
      const body = (await res.json()) as {
        choices?: { finish_reason?: string; message?: ChatMessage }[];
      };
      const choice = body.choices?.[0];
      const msg = choice?.message;
      if (!msg) throw new Error('AI provider returned no message');
      messages.push({ role: 'assistant', content: msg.content ?? null, tool_calls: msg.tool_calls });
      const toolCalls = (msg.tool_calls ?? []).map((c) => {
        let input: unknown = {};
        try {
          input = JSON.parse(c.function.arguments || '{}');
        } catch {
          input = { __invalid_json: true };
        }
        return { id: c.id, name: c.function.name, input };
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

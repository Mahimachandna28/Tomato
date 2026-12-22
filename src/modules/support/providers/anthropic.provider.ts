import Anthropic from '@anthropic-ai/sdk';
import type { ToolSpec } from '../tool-specs';
import type { AiProvider, AssistantTurn, Conversation, ToolResultMessage } from './types';

export const DEFAULT_ANTHROPIC_MODEL = 'claude-opus-5-5';
const FALLBACK_BETA = 'server-side-fallback-2026-07-01';
// Models that accept server-side refusal fallbacks with the "default" routing.
const FALLBACK_MODELS = new Set([
  'claude-opus-5-5',
  'claude-opus-5',
  'claude-fable-5-2',
  'claude-fable-5-1',
  'claude-sonnet-5-5',
]);

export interface AnthropicProviderOptions {
  apiKey?: string;
  baseURL?: string;
  model?: string;
  timeoutMs: number;
}

function toTurn(msg: Anthropic.Beta.BetaMessage): AssistantTurn {
  const text = msg.content
    .filter((b): b is Anthropic.Beta.BetaTextBlock => b.type === 'text')
    .map((b) => b.text)
    .join('\n')
    .trim();
  const toolCalls = msg.content
    .filter((b): b is Anthropic.Beta.BetaToolUseBlock => b.type === 'tool_use')
    .map((b) => ({ id: b.id, name: b.name, input: b.input }));
  const stop: AssistantTurn['stop'] =
    msg.stop_reason === 'tool_use'
      ? 'tool_use'
      : msg.stop_reason === 'end_turn'
        ? 'end'
        : msg.stop_reason === 'refusal'
          ? 'refusal'
          : msg.stop_reason === 'max_tokens'
            ? 'max_tokens'
            : 'other';
  return { text, toolCalls, stop };
}

/** Claude via the official Anthropic SDK (Messages API, manual tool loop). */
export class AnthropicProvider implements AiProvider {
  readonly name = 'anthropic';
  readonly model: string;
  private readonly client: Anthropic;

  constructor(opts: AnthropicProviderOptions) {
    this.model = opts.model ?? DEFAULT_ANTHROPIC_MODEL;
    this.client = new Anthropic({
      // Without an explicit key the SDK resolves ANTHROPIC_API_KEY / auth profiles itself.
      ...(opts.apiKey ? { apiKey: opts.apiKey } : {}),
      ...(opts.baseURL ? { baseURL: opts.baseURL } : {}),
      timeout: opts.timeoutMs,
      maxRetries: 1,
    });
  }

  open(system: string, tools: ToolSpec[]): Conversation {
    const messages: Anthropic.Beta.BetaMessageParam[] = [];
    const useFallbacks = FALLBACK_MODELS.has(this.model);
    const send = async (): Promise<AssistantTurn> => {
      const msg = await this.client.beta.messages.create({
        model: this.model,
        max_tokens: 4096,
        system,
        // Short, grounded customer-support answers: low effort keeps latency down.
        output_config: { effort: 'low' },
        tools: tools.map((t) => ({ ...t, strict: true })),
        tool_choice: { type: 'auto' },
        messages,
        ...(useFallbacks ? { betas: [FALLBACK_BETA], fallbacks: 'default' as const } : {}),
      });
      // Append the full content (thinking / fallback blocks included) unchanged.
      messages.push({ role: 'assistant', content: msg.content as Anthropic.Beta.BetaContentBlockParam[] });
      return toTurn(msg);
    };
    return {
      start: async (userText: string) => {
        messages.push({ role: 'user', content: userText });
        return send();
      },
      continueWith: async (results: ToolResultMessage[]) => {
        messages.push({
          role: 'user',
          content: results.map((r) => ({
            type: 'tool_result' as const,
            tool_use_id: r.id,
            content: r.content,
            is_error: r.isError,
          })),
        });
        return send();
      },
    };
  }
}

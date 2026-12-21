import { env } from '../../config/env';
import { logger } from '../../config/logger';
import { AnthropicProvider } from './providers/anthropic.provider';
import { OpenAiProvider } from './providers/openai.provider';
import type { AiProvider } from './providers/types';

export type { AiProvider, AssistantTurn, Conversation, ToolCall, ToolResultMessage } from './providers/types';

let override: AiProvider | null | undefined;
let cached: AiProvider | null | undefined;

/** Tests inject a scripted provider; pass undefined to restore env-based selection. */
export function setAiProviderOverride(p: AiProvider | null | undefined): void {
  override = p;
}

/**
 * Resolves the configured provider, or null when AI is disabled or
 * misconfigured — the support service then answers deterministically.
 */
export function getAiProvider(): AiProvider | null {
  if (override !== undefined) return override;
  if (cached !== undefined) return cached;
  cached = build();
  return cached;
}

function build(): AiProvider | null {
  switch (env.AI_PROVIDER) {
    case 'anthropic':
      return new AnthropicProvider({
        apiKey: env.AI_API_KEY,
        baseURL: env.AI_BASE_URL,
        model: env.AI_MODEL,
        timeoutMs: env.AI_TIMEOUT_MS,
      });
    case 'openai':
      if (!env.AI_API_KEY || !env.AI_MODEL) {
        logger.warn('AI_PROVIDER=openai needs AI_API_KEY and AI_MODEL; using deterministic support answers');
        return null;
      }
      return new OpenAiProvider({
        apiKey: env.AI_API_KEY,
        baseURL: env.AI_BASE_URL,
        model: env.AI_MODEL,
        timeoutMs: env.AI_TIMEOUT_MS,
      });
    default:
      return null;
  }
}

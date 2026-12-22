import type { ToolSpec } from '../tool-specs';

/** Provider-neutral view of one model turn inside the support tool loop. */
export interface ToolCall {
  id: string;
  name: string;
  input: unknown;
}

export interface ToolResultMessage {
  id: string;
  /** JSON string returned by the backend tool. */
  content: string;
  isError: boolean;
}

export interface AssistantTurn {
  text: string;
  toolCalls: ToolCall[];
  stop: 'tool_use' | 'end' | 'refusal' | 'max_tokens' | 'other';
}

/**
 * A conversation keeps the provider's native message history, so provider
 * specific blocks (e.g. thinking blocks) are echoed back unchanged.
 */
export interface Conversation {
  start(userText: string): Promise<AssistantTurn>;
  continueWith(results: ToolResultMessage[]): Promise<AssistantTurn>;
}

export interface AiProvider {
  readonly name: string;
  readonly model: string;
  open(system: string, tools: ToolSpec[]): Conversation;
}

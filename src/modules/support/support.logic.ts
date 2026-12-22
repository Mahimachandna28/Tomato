/**
 * Pure support logic shared by the Node backend and the Cloudflare Worker:
 * intent detection, the grounding check for model answers, and the wording
 * helpers of the deterministic fallback.
 */
import type { ToolOutput, ToolScope } from './tool-specs';

export interface ToolLogEntry {
  name: string;
  ok: boolean;
  output: ToolOutput;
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

export function fmtMinutes(seconds: number): string {
  const m = Math.max(1, Math.round(seconds / 60));
  return `${m} minute${m === 1 ? '' : 's'}`;
}

export const STATUS_TEXT: Record<string, string> = {
  PLACED: 'has been placed and is waiting for the restaurant to accept it',
  ACCEPTED: 'has been accepted and is being prepared',
  READY: 'is ready at the restaurant',
  PICKED_UP: 'has been picked up and is on its way',
  DELIVERED: 'has been delivered',
  CANCELLED: 'has been cancelled',
};

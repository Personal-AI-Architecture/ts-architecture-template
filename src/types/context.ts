import { stringifyMemoryJson } from "./json";
import { type CanonicalMessage, type ContentPart, type ModelMessage, type ModelToolDefinition, type ToolDefinition } from "./contracts";

export type ContextLimits = Record<string, Record<string, number>>;

export const DEFAULT_CONTEXT_LIMITS: ContextLimits = { local: { mock: 8192 } };

export function modelLimit(limits: ContextLimits, provider: string, model: string): number | null {
  const value = limits[provider]?.[model];
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0 ? value : null;
}

/** UTF-8 bytes conservatively upper-bound ordinary token counts. */
export function contextCost(
  messages: (ModelMessage | CanonicalMessage)[], tools: (ModelToolDefinition | ToolDefinition)[] = [], contextData?: ContentPart[]
): number {
  return new TextEncoder().encode(stringifyMemoryJson({ messages, tools, context_data: contextData })).length + 384;
}

export function selectCompleteTurns(
  messages: CanonicalMessage[],
  tools: ToolDefinition[],
  limit: number,
  incompleteTurns: ReadonlySet<number> = new Set()
): { messages: CanonicalMessage[]; omitted_turn_count: number } | null {
  const turns: { start: number; messages: CanonicalMessage[] }[] = [];
  for (const [index, message] of messages.entries()) {
    if (message.role === "user" || turns.length === 0) turns.push({ start: index, messages: [] });
    turns[turns.length - 1].messages.push(message);
  }
  let selected: CanonicalMessage[] = [];
  let kept = 0;
  for (let index = turns.length - 1; index >= 0; index -= 1) {
    const turn = turns[index];
    if (index < turns.length - 1 &&
        (incompleteTurns.has(turn.start) || !isCompleteTurn(turn.messages))) continue;
    const candidate = [...turn.messages, ...selected];
    if (contextCost(candidate, tools) > limit) {
      if (kept === 0) return null;
      break;
    }
    selected = candidate;
    kept += 1;
  }
  return { messages: selected, omitted_turn_count: turns.length - kept };
}

function isCompleteTurn(messages: CanonicalMessage[]): boolean {
  if (messages[0]?.role === "system" && messages.every((message) => message.role === "system")) return true;
  const last = messages[messages.length - 1];
  if (messages[0]?.role !== "user" || last?.role !== "assistant") return false;
  const pendingCalls = new Set<string>();
  for (const message of messages) {
    if (message.role !== "assistant" && message.role !== "tool") continue;
    const parts = Array.isArray(message.content) ? message.content : [];
    if (message.role === "assistant") {
      if (pendingCalls.size > 0) return false;
      const calls = new Set([
        ...(message.tool_calls ?? []).map((call) => call.id),
        ...parts.flatMap((part) => part.type === "tool_call" ? [part.id] : [])
      ]);
      for (const id of calls) pendingCalls.add(id);
    } else {
      const results = parts.flatMap((part) => part.type === "tool_result" ? [part.tool_call_id] : []);
      for (const id of results.length > 0 ? results : [message.tool_call_id]) {
        if (!pendingCalls.delete(id)) return false;
      }
    }
  }
  return pendingCalls.size === 0;
}

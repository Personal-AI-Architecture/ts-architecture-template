import {
  type AgentLoopStreamErrorCode,
  type AgentLoopStreamEvent,
  type AgentLoopStreamEventName,
  type ModelStreamChunk
} from "../types/contracts";
import { toSafeClientMessage } from "../types/safety";
import { CredentialBindingError } from "../types/network";

const ALLOWED_AGENT_LOOP_EVENTS: AgentLoopStreamEventName[] = [
  "text-delta",
  "tool-call",
  "tool-result",
  "done",
  "error"
];

const CONTEXT_OVERFLOW_PATTERN =
  /(maximum\s+context|context\s+(window|length)|too\s+many\s+tokens|token\s+limit|prompt\s+too\s+long)/i;

function asRecord(value: unknown): Record<string, unknown> | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return undefined;
  }
  return value as Record<string, unknown>;
}

function toStringValue(value: unknown): string | undefined {
  return typeof value === "string" && value.trim().length > 0 ? value.trim() : undefined;
}

function defaultErrorMessage(code: AgentLoopStreamErrorCode): string {
  if (code === "context_limit_unknown") {
    return "No safe context limit is known for the selected provider and model.";
  }
  if (code === "context_overflow") {
    return "Context window exceeded. Reduce prompt size or start a new conversation.";
  }
  if (code === "tool_error") {
    return "Tool execution failed.";
  }
  if (code === "auth_error") {
    return "Authentication context was rejected.";
  }
  if (code === "model_unavailable") {
    return "The selected model is unavailable through the selected provider.";
  }
  if (code === "capability_unsupported") {
    return "The selected model does not support the requested capability.";
  }
  return "Model provider failed to complete the stream.";
}

export function isAllowedAgentLoopEventName(value: string): value is AgentLoopStreamEventName {
  return ALLOWED_AGENT_LOOP_EVENTS.includes(value as AgentLoopStreamEventName);
}

export function createTextDeltaEvent(data: Record<string, unknown>): AgentLoopStreamEvent {
  return {
    event: "text-delta",
    data
  };
}

export function createToolCallEvent(data: Record<string, unknown>): AgentLoopStreamEvent {
  return {
    event: "tool-call",
    data
  };
}

export function createToolResultEvent(data: Record<string, unknown>): AgentLoopStreamEvent {
  return {
    event: "tool-result",
    data
  };
}

export function createDoneEvent(data?: Record<string, unknown>): AgentLoopStreamEvent {
  const finishReason =
    (typeof data?.finish_reason === "string" && data.finish_reason) ||
    (typeof data?.reason === "string" && data.reason) ||
    "stop";

  return {
    event: "done",
    data: {
      ...(data ?? {}),
      finish_reason: finishReason
    }
  };
}

export function createErrorEvent(
  code: AgentLoopStreamErrorCode,
  overrideMessage?: string,
  capability?: string
): AgentLoopStreamEvent<{ code: AgentLoopStreamErrorCode; message: string; capability?: string }> {
  const message = toSafeClientMessage(overrideMessage, defaultErrorMessage(code));
  return {
    event: "error",
    data: {
      code,
      message,
      ...(code === "capability_unsupported" && capability ? { capability } : {})
    }
  };
}

export function isContextOverflowError(error: unknown): boolean {
  const message = error instanceof Error ? error.message : toStringValue(error);
  if (!message) {
    return false;
  }
  return CONTEXT_OVERFLOW_PATTERN.test(message);
}

export function classifyProviderErrorCode(error: unknown): AgentLoopStreamErrorCode {
  const structured = asRecord(error);
  if (structured?.code === "model_unavailable") {
    return "model_unavailable";
  }
  if (structured?.code === "capability_unsupported" && toStringValue(structured.capability)) {
    return "capability_unsupported";
  }
  return isContextOverflowError(error) ? "context_overflow" : "provider_error";
}

export function toProviderErrorEvent(error: unknown): AgentLoopStreamEvent {
  if (error instanceof CredentialBindingError) return createErrorEvent("provider_error", error.message);
  const code = classifyProviderErrorCode(error);
  return createErrorEvent(code, undefined, code === "capability_unsupported" ? toStringValue(asRecord(error)?.capability) : undefined);
}

export function toErrorEventFromChunk(chunk: ModelStreamChunk): AgentLoopStreamEvent {
  const delta = asRecord(chunk.delta);
  const rawCode = toStringValue(delta?.code);
  const rawMessage = toStringValue(delta?.message);

  if (rawCode === "tool_error") {
    return createErrorEvent("tool_error", rawMessage);
  }
  if (rawCode === "model_unavailable") {
    return createErrorEvent("model_unavailable");
  }
  if (rawCode === "capability_unsupported") {
    const capability = toStringValue(delta?.capability);
    return capability ? createErrorEvent("capability_unsupported", undefined, capability) : createErrorEvent("provider_error");
  }
  if (rawCode === "context_overflow") {
    return createErrorEvent("context_overflow", rawMessage);
  }
  if (rawCode === "context_limit_unknown") {
    return createErrorEvent("context_limit_unknown", rawMessage);
  }

  if (rawMessage && CONTEXT_OVERFLOW_PATTERN.test(rawMessage)) {
    return createErrorEvent("context_overflow", rawMessage);
  }

  return createErrorEvent("provider_error", rawMessage);
}

export function toStreamEventFromModelChunk(chunk: ModelStreamChunk): AgentLoopStreamEvent | null {
  const data = asRecord(chunk.delta) ?? {};

  if (chunk.type === "text-delta") {
    return createTextDeltaEvent({
      ...data,
      content: typeof data.content === "string" ? data.content : data.text
    });
  }

  if (chunk.type === "tool-call") {
    return createToolCallEvent(data);
  }

  if (chunk.type === "tool-result") {
    return createToolResultEvent(data);
  }

  if (chunk.type === "error") {
    return toErrorEventFromChunk(chunk);
  }

  if (chunk.type === "done") {
    return createDoneEvent(data);
  }

  return null;
}

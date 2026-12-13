import { randomUUID } from "node:crypto";
import { stringifyMemoryJson } from "../types/json";
import {
  type CanonicalMessage,
  type ModelAdapter,
  type ModelChatRequest,
  type ModelMessage,
  type ModelStreamChunk,
  normalizeToolDefinition
} from "../types/contracts";

export interface MockAdapterConfig {
  response_text?: string;
  tool_call_triggers?: string[];
  scripted_chunks?: ModelStreamChunk[];
}

const DEFAULT_TOOL_TRIGGERS = ["tool", "call", "invoke", "use"];

function textFromMessage(message: CanonicalMessage | ModelMessage | undefined): string {
  if (!message) return "";
  if (typeof message.content === "string") return message.content.trim();
  return message.content.flatMap((part) => {
    if (part.type === "text") return [part.text];
    if (part.type === "tool_result") return [stringifyMemoryJson(part.result) ?? ""];
    return [];
  }).join("\n").trim();
}

function toTextChunks(value: string): string[] {
  const normalized = value.trim();
  if (normalized.length === 0) {
    return [];
  }

  const words = normalized.split(/\s+/g);
  const chunks: string[] = [];
  let buffer = "";

  for (const word of words) {
    const next = buffer.length > 0 ? `${buffer} ${word}` : word;
    if (next.length > 24 && buffer.length > 0) {
      chunks.push(`${buffer} `);
      buffer = word;
      continue;
    }
    buffer = next;
  }

  if (buffer.length > 0) {
    chunks.push(buffer);
  }

  return chunks;
}

function shouldEmitToolCall(request: ModelChatRequest, triggers: string[]): boolean {
  if (request.tools.length === 0 || request.messages[request.messages.length - 1]?.role !== "user") {
    return false;
  }

  const lastUserMessage = [...request.messages].reverse().find((message) => message.role === "user");
  const content = textFromMessage(lastUserMessage).toLowerCase();
  return triggers.some((trigger) => content.includes(trigger.toLowerCase()));
}

async function* streamScriptedChunks(chunks: ModelStreamChunk[]): AsyncGenerator<ModelStreamChunk> {
  for (const chunk of chunks) {
    yield chunk;
    if (chunk.type === "done" || chunk.type === "error") return;
  }
  yield { type: "done", delta: { finish_reason: "stop" } };
}

function responseTextForRequest(request: ModelChatRequest, configured: string | undefined): string {
  if (configured && configured.trim().length > 0) {
    return configured;
  }

  const lastToolMessage = request.messages[request.messages.length - 1];
  if (lastToolMessage?.role === "tool") {
    return `Tool result received: ${textFromMessage(lastToolMessage)}`;
  }

  const lastUserMessage = [...request.messages].reverse().find((message) => message.role === "user");
  const userContent = textFromMessage(lastUserMessage);
  return userContent.length > 0 ? `Mock response: ${userContent}` : "Mock response";
}

export function createMockAdapter(config: MockAdapterConfig = {}): ModelAdapter {
  const toolCallTriggers =
    config.tool_call_triggers && config.tool_call_triggers.length > 0
      ? config.tool_call_triggers
      : DEFAULT_TOOL_TRIGGERS;

  return {
    name: "mock",
    async *stream(request: ModelChatRequest): AsyncGenerator<ModelStreamChunk> {
      if (config.scripted_chunks && config.scripted_chunks.length > 0) {
        yield* streamScriptedChunks(config.scripted_chunks);
        return;
      }

      for (const message of request.messages) {
        if (!Array.isArray(message.content)) continue;
        const unsupported = message.content.find((part) => part.type === "image" || part.type === "file");
        if (unsupported) {
          yield { type: "error", delta: { code: "capability_unsupported", capability: `${unsupported.type}_input`,
            message: "The local mock supports text and tool results." } };
          return;
        }
      }

      if (shouldEmitToolCall(request, toolCallTriggers)) {
        const text = textFromMessage(request.messages[request.messages.length - 1]).toLowerCase();
        const tools = request.tools.map(normalizeToolDefinition);
        const selectedTool = tools.find(tool => tool?.source && text.includes(`${tool.source}__${tool.name}`.toLowerCase()))
          ?? tools.find(tool => tool && text.includes(tool.name.toLowerCase())) ?? tools[0];
        yield {
          type: "tool-call",
          delta: {
            id: `mock-${randomUUID()}`,
            name: selectedTool?.name ?? "",
            arguments: { input: "mock" },
            source_id: selectedTool?.source ?? "internal"
          }
        };

        yield {
          type: "text-delta",
          delta: {
            content: `Calling tool ${selectedTool?.name ?? "tool"}`
          }
        };

        yield { type: "done", delta: { finish_reason: "tool_calls" } };
        return;
      }

      const text = responseTextForRequest(request, config.response_text);
      for (const chunk of toTextChunks(text)) {
        yield {
          type: "text-delta",
          delta: {
            content: chunk
          }
        };
      }

      yield { type: "done", delta: { finish_reason: "stop" } };
    }
  };
}

import {
  type CanonicalMessage,
  type ContentPart,
  type AgentLoopChatRequest,
  type AgentLoopStreamEvent,
  type ModelAdapter,
  type ModelChatRequest,
  type ToolCall,
  type ToolDefinition,
  normalizeToolCall,
  normalizeToolDefinition
} from "../types/contracts";
import { emitAuditLog } from "../types/audit";
import { toErrorDiagnostics } from "../types/safety";
import { createErrorEvent, createDoneEvent, toProviderErrorEvent, toStreamEventFromModelChunk } from "./stream";
import { createToolExecutor, type ToolExecutor } from "./tool-executor";
import { DEFAULT_CONTEXT_LIMITS, contextCost, modelLimit, type ContextLimits } from "../types/context";

export interface AgentLoopConfig {
  model_adapter: ModelAdapter;
  tools: ToolDefinition[];
  tool_executor?: ToolExecutor;
  allowed_tool_sources?: string[];
  context_limits?: ContextLimits;
  load_tools?: () => Promise<{ tools: ToolDefinition[]; tool_executor: ToolExecutor }>;
}

export interface AgentLoop {
  run(request: AgentLoopChatRequest): AsyncGenerator<AgentLoopStreamEvent>;
}

export interface AgentLoopChatHandlerRequest {
  method: string;
  path: string;
  headers?: Record<string, string | string[] | undefined>;
  body: AgentLoopChatRequest;
}

export interface AgentLoopChatHandler {
  readonly context_limits: ContextLimits;
  handle(request: AgentLoopChatHandlerRequest): AsyncGenerator<AgentLoopStreamEvent>;
}

interface ToolCallState {
  id: string;
  name: string;
  arguments: string;
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return undefined;
  }
  return value as Record<string, unknown>;
}

function toStringValue(value: unknown): string {
  return typeof value === "string" ? value : "";
}

function copyToolDefinitions(tools: ToolDefinition[]): ToolDefinition[] {
  return tools.map((tool) => normalizeToolDefinition(tool)).filter((tool): tool is ToolDefinition => Boolean(tool));
}

function copyMessages(messages: CanonicalMessage[]): CanonicalMessage[] {
  return messages.map((message) => {
    if (message.role === "assistant") {
      return {
        role: "assistant",
        content: message.content,
        tool_calls: message.tool_calls
          ?.map((toolCall) => normalizeToolCall(toolCall))
          .filter((toolCall): toolCall is ToolCall => Boolean(toolCall))
      };
    }

    if (message.role === "tool") {
      return {
        role: "tool",
        content: message.content,
        tool_call_id: message.tool_call_id
      };
    }

    return {
      role: message.role,
      content: message.content
    };
  });
}

function toModelRequest(
  messages: CanonicalMessage[], tools: ToolDefinition[], model: string, provider: string, contextData?: ContentPart[]
): ModelChatRequest {
  return {
    messages: copyMessages(messages),
    ...(contextData ? { context_data: contextData } : {}),
    tools,
    stream: true,
    model,
    provider
  };
}

function hasCorrelationId(request: AgentLoopChatRequest): boolean {
  return typeof request?.metadata?.correlation_id === "string" && request.metadata.correlation_id.trim().length > 0;
}

function readHeaderValue(
  headers: Record<string, string | string[] | undefined> | undefined,
  headerName: string
): string | undefined {
  if (!headers) {
    return undefined;
  }

  const target = headerName.toLowerCase();
  for (const [key, value] of Object.entries(headers)) {
    if (key.toLowerCase() !== target) {
      continue;
    }

    if (Array.isArray(value)) {
      return value.find((item) => typeof item === "string" && item.trim().length > 0);
    }

    return typeof value === "string" && value.trim().length > 0 ? value : undefined;
  }

  return undefined;
}

function hasActorHeaders(headers: Record<string, string | string[] | undefined> | undefined): boolean {
  const actorId = readHeaderValue(headers, "X-Actor-ID");
  const actorPermissions = readHeaderValue(headers, "X-Actor-Permissions");
  return Boolean(actorId && actorPermissions);
}

function parseActorPermissionsHeader(value: string | undefined): string[] {
  if (!value) {
    return [];
  }
  return value
    .split(",")
    .map((entry) => entry.trim())
    .filter((entry) => entry.length > 0);
}

function initializeToolCallState(delta: Record<string, unknown>, fallbackId: string): ToolCallState {
  const id = toStringValue(delta.id).trim();
  const source = asRecord(delta.function) ?? delta;
  const name = toStringValue(source.name);
  const args = toStringValue(source.arguments);

  return {
    id: id.length > 0 ? id : fallbackId,
    name,
    arguments: args
  };
}

function mergeToolCallState(
  current: ToolCallState,
  delta: Record<string, unknown>,
  fallbackId: string
): ToolCallState {
  const id = toStringValue(delta.id).trim();
  const source = asRecord(delta.function) ?? delta;
  const name = toStringValue(source.name);
  const args = toStringValue(source.arguments);

  return {
    id: id.length > 0 ? id : current.id || fallbackId,
    name: name.length > 0 ? name : current.name,
    arguments: args.length > 0 ? `${current.arguments}${args}` : current.arguments
  };
}

function upsertToolCallState(toolCalls: ToolCallState[], delta: Record<string, unknown>): ToolCallState {
  const deltaId = toStringValue(delta.id).trim();
  const fallbackId = `tool-call-${toolCalls.length + 1}`;

  if (deltaId.length > 0) {
    const existingIndex = toolCalls.findIndex((toolCall) => toolCall.id === deltaId);
    if (existingIndex >= 0) {
      const next = mergeToolCallState(toolCalls[existingIndex], delta, fallbackId);
      toolCalls[existingIndex] = next;
      return next;
    }

    const created = initializeToolCallState(delta, fallbackId);
    toolCalls.push(created);
    return created;
  }

  if (toolCalls.length === 0) {
    const created = initializeToolCallState(delta, fallbackId);
    toolCalls.push(created);
    return created;
  }

  const lastIndex = toolCalls.length - 1;
  const next = mergeToolCallState(toolCalls[lastIndex], delta, fallbackId);
  toolCalls[lastIndex] = next;
  return next;
}

function toToolCalls(states: ToolCallState[]): ToolCall[] {
  return states
    .filter((state) => state.name.trim().length > 0)
    .map((state) => normalizeToolCall({ id: state.id, name: state.name, arguments: state.arguments }))
    .filter((toolCall): toolCall is ToolCall => Boolean(toolCall));
}

function sourceIdForToolName(name: string, tools: ToolDefinition[]): string {
  const configured = tools.find((tool) => tool.name === name);
  if (configured?.source && configured.source.trim().length > 0) {
    return configured.source.trim();
  }

  const inferred = /^([a-z0-9]+)[_:-]/i.exec(name.trim())?.[1];
  return inferred && inferred.length > 0 ? inferred : "internal";
}

function serializeToolOutput(value: unknown): string {
  if (typeof value === "string") {
    return value;
  }

  try {
    const serialized = JSON.stringify(value);
    return typeof serialized === "string" ? serialized : String(value);
  } catch {
    return String(value);
  }
}

function appendAssistantMessage(messages: CanonicalMessage[], text: string, toolCalls: ToolCall[]): void {
  if (text.length === 0 && toolCalls.length === 0) {
    return;
  }

  messages.push({
    role: "assistant",
    content: text,
    ...(toolCalls.length > 0 ? { tool_calls: toolCalls } : {})
  });
}

export function createAgentLoop(config: AgentLoopConfig): AgentLoop {
  if (!config?.model_adapter) {
    throw new Error("Agent loop requires a model adapter.");
  }

  const configuredTools = copyToolDefinitions(config.tools ?? []);
  const contextLimits = config.context_limits ?? config.model_adapter.context_limits ?? DEFAULT_CONTEXT_LIMITS;
  const toolExecutor =
    config.tool_executor ??
    createToolExecutor({
      tools: configuredTools,
      allowed_tool_sources: config.allowed_tool_sources
    });

  return {
    async *run(request: AgentLoopChatRequest): AsyncGenerator<AgentLoopStreamEvent> {
      const authContext = asRecord(request.auth_context);
      if (authContext && Object.keys(authContext).some((key) => !["actor", "authentication_id", "authenticated_at", "expires_at", "correlation_id"].includes(key))) {
        yield createErrorEvent("auth_error", "Authentication context was rejected.");
        return;
      }
      if (typeof request.model !== "string" || request.model.trim().length === 0 ||
          typeof request.provider !== "string" || request.provider.trim().length === 0) {
        yield createErrorEvent("provider_error", "Missing selected model or provider.");
        return;
      }
      const limit = modelLimit(contextLimits, request.provider, request.model);
      if (limit === null) {
        yield createErrorEvent("context_limit_unknown", "No safe context limit for selected provider and model.");
        return;
      }
      const messages = copyMessages(request.messages ?? []);
      const summary = request.context_summary;
      let contextData: ContentPart[] | undefined;
      if (summary) {
        if (summary.source !== "gateway" || summary.method !== "deterministic" ||
            !Number.isSafeInteger(summary.omitted_turn_count) || summary.omitted_turn_count < 1 ||
            typeof summary.text !== "string" || summary.text.length === 0) {
          yield createErrorEvent("provider_error", "Invalid context summary.");
          return;
        }
        contextData = [{ type: "text", text: summary.text }];
      }
      let nextModelRequest = toModelRequest(messages, configuredTools, request.model, request.provider, contextData);

      while (true) {
        if (contextCost(nextModelRequest.messages, configuredTools, nextModelRequest.context_data) > limit) {
          yield createErrorEvent("context_overflow", "Selected model context window exceeded.");
          return;
        }
        let assistantText = "";
        let doneDelta: Record<string, unknown> | undefined;
        const toolCallStates: ToolCallState[] = [];

        try {
          for await (const chunk of config.model_adapter.stream(nextModelRequest)) {
            if (chunk.type === "done") {
              doneDelta = asRecord(chunk.delta);
              break;
            }

            if (chunk.type === "error") {
              const event = toStreamEventFromModelChunk(chunk);
              if (event) {
                yield event;
              }
              return;
            }

            if (chunk.type === "text-delta") {
              const data = asRecord(chunk.delta) ?? {};
              const text = toStringValue(data.content) || toStringValue(data.text);
              assistantText += text;
            }

            if (chunk.type === "tool-call") {
              const data = asRecord(chunk.delta) ?? {};
              const next = upsertToolCallState(toolCallStates, data);
              yield {
                event: "tool-call",
                data: {
                  id: next.id,
                  source_id: sourceIdForToolName(next.name, configuredTools),
                  name: next.name,
                  arguments: normalizeToolCall({
                    id: next.id,
                    name: next.name,
                    arguments: next.arguments,
                    source_id: sourceIdForToolName(next.name, configuredTools)
                  })?.arguments ?? {}
                }
              };
              continue;
            }

            const mapped = toStreamEventFromModelChunk(chunk);
            if (mapped && mapped.event !== "done") {
              yield mapped;
            }
          }
        } catch (error) {
          emitAuditLog({
            category: "agent-loop",
            action: "provider_stream_error",
            outcome: "failure",
            correlation_id: request.metadata.correlation_id,
            actor_id: typeof request.metadata.actor_id === "string" ? request.metadata.actor_id : undefined,
            diagnostics: toErrorDiagnostics(error)
          });
          yield toProviderErrorEvent(error);
          return;
        }

        const toolCalls = toToolCalls(toolCallStates).map((toolCall) => ({
          ...toolCall,
          source_id: toolCall.source_id ?? sourceIdForToolName(toolCall.name, configuredTools)
        }));
        appendAssistantMessage(messages, assistantText, toolCalls);

        if (toolCalls.length === 0) {
          yield createDoneEvent(doneDelta);
          return;
        }

        let executionResults;
        try {
          executionResults = await toolExecutor.executeMany(toolCalls, { metadata: request.metadata });
        } catch (error) {
          emitAuditLog({
            category: "agent-loop",
            action: "tool_execution_error",
            outcome: "failure",
            correlation_id: request.metadata.correlation_id,
            actor_id: typeof request.metadata.actor_id === "string" ? request.metadata.actor_id : undefined,
            diagnostics: toErrorDiagnostics(error)
          });
          yield createErrorEvent("tool_error");
          return;
        }

        let hasFailure = false;

        for (const result of executionResults) {
          const toolName = result.tool_call.name;
          const toolCallId = result.tool_call.id;
          const approvalFields = {
            ...(result.approval_request ? { approval_request: result.approval_request } : {}),
            ...(result.approval_result ? { approval_result: result.approval_result } : {})
          };

          if (!result.ok) {
            hasFailure = true;
            if (Object.keys(approvalFields).length > 0 || result.failure_code) {
              yield {
                event: "tool-result",
                data: {
                  id: toolCallId,
                  source_id: result.tool_call.source_id ?? sourceIdForToolName(toolName, configuredTools),
                  name: toolName,
                  error: result.failure_code ?? "tool_error",
                  ...approvalFields
                }
              };
            }
            continue;
          }

          messages.push({
            role: "tool",
            tool_call_id: toolCallId,
            content: result.content
          });

          yield {
            event: "tool-result",
            data: {
              id: toolCallId,
              source_id: result.tool_call.source_id ?? sourceIdForToolName(toolName, configuredTools),
              name: toolName,
              output: serializeToolOutput(result.output),
              ...approvalFields
            }
          };
        }

        if (hasFailure) {
          yield createErrorEvent("tool_error");
          return;
        }

        nextModelRequest = toModelRequest(messages, configuredTools, request.model, request.provider, contextData);
      }
    }
  };
}

export function createAgentLoopChatHandler(config: AgentLoopConfig): AgentLoopChatHandler {
  return {
    context_limits: config.context_limits ?? config.model_adapter.context_limits ?? DEFAULT_CONTEXT_LIMITS,
    async *handle(request: AgentLoopChatHandlerRequest): AsyncGenerator<AgentLoopStreamEvent> {
      const method = typeof request?.method === "string" ? request.method.toUpperCase() : "";
      if (method !== "POST" || request?.path !== "/agent-loop/chat") {
        yield createErrorEvent("provider_error", "Invalid Agent Loop chat endpoint request.");
        return;
      }

      if (!hasActorHeaders(request.headers)) {
        yield createErrorEvent("provider_error", "Missing required Agent Loop actor headers.");
        return;
      }

      if (!request?.body || !Array.isArray(request.body.messages) || !hasCorrelationId(request.body)) {
        yield createErrorEvent("provider_error", "Invalid Agent Loop chat request payload.");
        return;
      }

      const actorId = readHeaderValue(request.headers, "X-Actor-ID");
      const actorPermissions = readHeaderValue(request.headers, "X-Actor-Permissions");
      const authContext = asRecord(request.body.auth_context);
      const actor = asRecord(authContext?.actor);
      if (
        typeof request.body.model !== "string" || request.body.model.trim().length === 0 ||
        typeof request.body.provider !== "string" || request.body.provider.trim().length === 0 ||
        actor?.id !== actorId || authContext?.correlation_id !== request.body.metadata.correlation_id
      ) {
        yield createErrorEvent("provider_error", "Invalid model or authenticated actor context.");
        return;
      }
      const bodyWithActorMetadata: AgentLoopChatRequest = {
        ...request.body,
        metadata: {
          ...request.body.metadata,
          ...(actorId ? { actor_id: actorId } : {}),
          actor_permissions: parseActorPermissionsHeader(actorPermissions)
        }
      };

      let loop: AgentLoop;
      try {
        const loaded = config.load_tools ? await config.load_tools() : undefined;
        loop = createAgentLoop(loaded ? { ...config, ...loaded } : config);
      } catch (error) {
        emitAuditLog({
          category: "agent-loop",
          action: "tool_source_discovery_error",
          outcome: "failure",
          correlation_id: bodyWithActorMetadata.metadata.correlation_id,
          diagnostics: toErrorDiagnostics(error)
        });
        yield createErrorEvent("tool_error", "Configured tool source is unavailable.");
        return;
      }
      yield* loop.run(bodyWithActorMetadata);
    }
  };
}

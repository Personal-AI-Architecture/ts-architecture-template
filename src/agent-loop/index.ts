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
import { createToolExecutor, type ToolExecutor, type ToolExecutionResult } from "./tool-executor";
import { DEFAULT_CONTEXT_LIMITS, contextCost, modelLimit, type ContextLimits } from "../types/context";

export interface AgentLoopConfig {
  model_adapter: ModelAdapter;
  bootstrap_prompt?: string;
  tools: ToolDefinition[];
  tool_executor?: ToolExecutor;
  select_model_tool_names?: () => ReadonlySet<string>;
  allowed_tool_sources?: string[];
  context_limits?: ContextLimits;
  load_tools?: (signal?: AbortSignal, context?: Record<string, unknown>) =>
    Promise<{ tools: ToolDefinition[]; tool_executor: ToolExecutor; select_model_tool_names?: () => ReadonlySet<string> }>;
  verify_auth_context?: (context: unknown) => boolean;
  authorize_turn?: (context: unknown) => Promise<boolean>;
}

export interface AgentLoop {
  run(request: AgentLoopChatRequest, signal?: AbortSignal): AsyncGenerator<AgentLoopStreamEvent>;
}

export interface AgentLoopChatHandlerRequest {
  method: string;
  path: string;
  headers?: Record<string, string | string[] | undefined>;
  body: AgentLoopChatRequest;
  signal?: AbortSignal;
}

export interface AgentLoopChatHandler {
  readonly context_limits: ContextLimits;
  handle(request: AgentLoopChatHandlerRequest): AsyncGenerator<AgentLoopStreamEvent>;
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
    messages: messages.map((message) => {
      const content: ContentPart[] = Array.isArray(message.content) ? [...message.content]
        : message.role === "tool" ? [{ type: "tool_result", tool_call_id: message.tool_call_id, result: message.content }]
          : message.content ? [{ type: "text", text: message.content }] : [];
      if (message.role === "assistant" && !content.some(part => part.type === "tool_call")) {
        for (const call of message.tool_calls ?? []) {
          content.push({ type: "tool_call", id: call.id, source_id: call.source_id ?? sourceIdForToolName(call.name, tools),
            name: call.name, arguments: call.arguments });
        }
      }
      if (content.length === 0) content.push({ type: "text", text: "" });
      return { role: message.role, content };
    }),
    ...(contextData ? { context_data: contextData } : {}),
    tools: tools.map((tool) => ({
      name: tool.name, description: tool.description, parameters: tool.parameters,
      source: { id: tool.source ?? sourceIdForToolName(tool.name, tools), kind: tool.source_kind ?? "builtin" },
      visibility: {
        mode: tool.category === "discoverable" ? "discoverable" : "always_send",
        authorization: tool.authorization ?? "permitted"
      }
    })),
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
    async *run(request: AgentLoopChatRequest, signal?: AbortSignal): AsyncGenerator<AgentLoopStreamEvent> {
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
      const bootstrap = config.bootstrap_prompt?.trim() ?? "";
      const ownerInstructions = { role: "system" as const, content: bootstrap };
      if (bootstrap) messages.unshift(ownerInstructions);
      const loadedSkills = new Map<string, string>();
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
      const modelRequest = () => {
        const selectedNames = config.select_model_tool_names?.();
        const selectedTools = selectedNames ? configuredTools.filter(tool => selectedNames.has(tool.name)) : configuredTools;
        return toModelRequest(messages, selectedTools, request.model, request.provider, contextData);
      };
      let nextModelRequest = modelRequest();

      while (true) {
        if (signal?.aborted) break;
        if (config.authorize_turn && !await config.authorize_turn(authContext)) {
          yield createErrorEvent("auth_error", "The turn could not be authorized.");
          return;
        }
        if (contextCost(nextModelRequest.messages, nextModelRequest.tools, nextModelRequest.context_data) > limit) {
          yield createErrorEvent("context_overflow", "Selected model context window exceeded.");
          return;
        }
        let assistantText = "";
        let completed = false;
        let doneDelta: Record<string, unknown> | undefined;
        const calls = new Map<string, ToolCall>();

        try {
          for await (const chunk of config.model_adapter.stream(nextModelRequest, signal)) {
            if (signal?.aborted) break;
            if (chunk.type === "done") {
              completed = true;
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
              const call = normalizeToolCall({ id: data.id, name: data.name, arguments: data.arguments,
                invalid_arguments: data.invalid_arguments });
              if (!call?.id.trim() || calls.has(call.id)) {
                yield createErrorEvent("provider_error", "The model returned a missing or repeated tool call identity.");
                return;
              }
              call.source_id = sourceIdForToolName(call.name, configuredTools);
              calls.set(call.id, call);
              yield { event: "tool-call", data: { ...call } };
              continue;
            }

            const mapped = toStreamEventFromModelChunk(chunk);
            if (mapped && mapped.event !== "done") {
              yield mapped;
            }
          }
        } catch (error) {
          if (signal?.aborted) break;
          emitAuditLog({
            category: "agent-loop",
            action: "provider_stream_error",
            outcome: "failure",
            correlation_id: request.metadata.correlation_id,
            actor_id: typeof request.metadata.actor_id === "string" ? request.metadata.actor_id : undefined,
            diagnostics: toErrorDiagnostics(error)
          });
          const event = toProviderErrorEvent(error);
          yield assistantText || calls.size ? { ...event, data: { ...event.data, incomplete: true } } : event;
          return;
        }
        if (signal?.aborted) break;

        if (!completed) {
          yield { event: "error", data: {
            code: "provider_error", message: "The model stream ended before completion.", incomplete: true
          } };
          return;
        }

        const toolCalls = [...calls.values()];
        appendAssistantMessage(messages, assistantText, toolCalls);
        if (toolCalls.length === 0 && doneDelta?.finish_reason === "tool_calls") {
          yield createErrorEvent("provider_error", "The model returned an incomplete tool call.");
          return;
        }

        if (toolCalls.length === 0) {
          yield createDoneEvent(doneDelta);
          return;
        }

        let executionResults: ToolExecutionResult[];
        try {
          if (signal?.aborted) break;
          const approvalEvents: AgentLoopStreamEvent[] = [];
          let wake: (() => void) | undefined;
          let finished = false;
          const execution = toolExecutor.executeMany(toolCalls, {
            metadata: request.metadata, signal,
            emit_approval(event) {
              approvalEvents.push({ event: event.event, data: { ...event.data } });
              wake?.();
            },
            load_owner_skill(key, instructions) {
              loadedSkills.set(key, instructions);
              if (messages[0] !== ownerInstructions) messages.unshift(ownerInstructions);
              ownerInstructions.content = [bootstrap, ...[...loadedSkills].map(([path, instructions]) =>
                `Owner-enabled skill from Memory (${path}):\n${instructions}`)].filter(Boolean).join("\n\n");
            }
          });
          const complete = () => { finished = true; wake?.(); };
          void execution.then(complete, complete);
          while (!finished || approvalEvents.length) {
            const event = approvalEvents.shift();
            if (event) yield event;
            else await new Promise<void>(resolve => { wake = resolve; });
          }
          executionResults = await execution;
        } catch (error) {
          if (signal?.aborted) break;
          emitAuditLog({
            category: "agent-loop",
            action: "tool_execution_error",
            outcome: "failure",
            correlation_id: request.metadata.correlation_id,
            actor_id: typeof request.metadata.actor_id === "string" ? request.metadata.actor_id : undefined,
            diagnostics: toErrorDiagnostics(error)
          });
          executionResults = [];
        }
        if (signal?.aborted) break;

        const byId = new Map(executionResults.map((result) => [result.tool_call.id, result]));
        for (const call of toolCalls) {
          if (signal?.aborted) break;
          const result = byId.get(call.id);
          const toolName = call.name;
          const toolCallId = call.id;
          const approvalFields = {
            ...(result?.approval_request ? { approval_request: result.approval_request } : {}),
            ...(result?.approval_result ? { approval_result: result.approval_result } : {})
          };

          if (!result?.ok) {
            const failure = result?.failure_code ?? "execution_failed";
            messages.push({ role: "tool", tool_call_id: toolCallId,
              content: [{ type: "tool_result", tool_call_id: toolCallId, result: { error: failure }, is_error: true }] });
            yield {
              event: "tool-result",
              data: { id: toolCallId, source_id: call.source_id, name: toolName, error: failure, ...approvalFields }
            };
            continue;
          }

          messages.push({
            role: "tool",
            tool_call_id: toolCallId,
            content: [{ type: "tool_result", tool_call_id: toolCallId, result: result.output ?? null }]
          });

          yield {
            event: "tool-result",
            data: {
              id: toolCallId,
              source_id: call.source_id,
              name: toolName,
              output: serializeToolOutput(result.output),
              ...approvalFields
            }
          };
        }

        nextModelRequest = modelRequest();
      }
      emitAuditLog({ category: "loop", action: "cancelled", outcome: "cancelled",
        actor_id: request.metadata.actor_id, correlation_id: request.metadata.correlation_id });
      yield createErrorEvent("auth_error", "The active turn was cancelled.");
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
      const expiresAt = authContext?.expires_at;
      if (
        typeof request.body.model !== "string" || request.body.model.trim().length === 0 ||
        typeof request.body.provider !== "string" || request.body.provider.trim().length === 0 ||
        actor?.id !== actorId || authContext?.correlation_id !== request.body.metadata.correlation_id ||
        (expiresAt !== undefined && !(typeof expiresAt === "string" && Date.parse(expiresAt) > Date.now())) ||
        (config.verify_auth_context && !config.verify_auth_context(authContext))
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
        request.signal?.throwIfAborted();
        if (config.authorize_turn && !await config.authorize_turn(authContext)) {
          yield createErrorEvent("auth_error", "The turn could not be authorized.");
          return;
        }
        const loaded = config.load_tools ? await config.load_tools(request.signal, authContext) : undefined;
        loop = createAgentLoop(loaded ? { ...config, ...loaded } : config);
      } catch (error) {
        if (request.signal?.aborted) {
          yield createErrorEvent("auth_error", "The active turn was cancelled.");
          return;
        }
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
      yield* loop.run(bodyWithActorMetadata, request.signal);
    }
  };
}

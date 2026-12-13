import {
  type CanonicalMessage,
  type ContentPart,
  type AgentLoopCancelRequest,
  type AgentLoopCancelResponse,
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
import { combineAbortSignals } from "../types/cancellation";
import { stringifyMemoryJson } from "../types/json";

export interface AgentLoopConfig {
  model_adapter: ModelAdapter;
  bootstrap_prompt?: string;
  bootstrap_actor_id?: string;
  tools: ToolDefinition[];
  tool_executor?: ToolExecutor;
  select_model_tool_names?: () => ReadonlySet<string>;
  select_model_tools?: (tool: ToolDefinition) => boolean;
  allowed_tool_sources?: string[];
  context_limits?: ContextLimits;
  load_tools?: (signal?: AbortSignal, context?: Record<string, unknown>) =>
    Promise<{ tools: ToolDefinition[]; tool_executor: ToolExecutor; select_model_tool_names?: () => ReadonlySet<string>;
      select_model_tools?: (tool: ToolDefinition) => boolean }>;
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
  cancel(request: AgentLoopCancelRequest): AgentLoopCancelResponse;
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
    const extensions = message.extensions ? { extensions: message.extensions } : {};
    if (message.role === "assistant") {
      return {
        role: "assistant",
        content: message.content, ...extensions,
        tool_calls: message.tool_calls
          ?.map((toolCall) => normalizeToolCall(toolCall))
          .filter((toolCall): toolCall is ToolCall => Boolean(toolCall))
      };
    }

    if (message.role === "tool") {
      return {
        role: "tool",
        content: message.content, ...extensions,
        tool_call_id: message.tool_call_id
      };
    }

    return {
      role: message.role,
      content: message.content, ...extensions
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
      return { role: message.role, content, ...(message.extensions ? { extensions: message.extensions } : {}) };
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
  const matches = tools.filter((tool) => tool.name === name);
  return matches[0]?.source?.trim() || /^([a-z0-9]+)[_:-]/i.exec(name.trim())?.[1] || "internal";
}

function serializeToolOutput(value: unknown): string {
  if (typeof value === "string") {
    return value;
  }

  try {
    const serialized = stringifyMemoryJson(value);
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
      const actorId = asRecord(authContext?.actor)?.id;
      const bootstrap = config.bootstrap_actor_id === undefined || config.bootstrap_actor_id === actorId
        ? config.bootstrap_prompt?.trim() ?? "" : "";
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
        const selectedTools = config.select_model_tools ? configuredTools.filter(config.select_model_tools)
          : selectedNames ? configuredTools.filter(tool => selectedNames.has(tool.name)) : configuredTools;
        return toModelRequest(messages, selectedTools, request.model, request.provider, contextData);
      };
      let nextModelRequest = modelRequest();

      while (true) {
        if (signal?.aborted) break;
        if (config.authorize_turn && !await config.authorize_turn(authContext)) {
          yield createErrorEvent("auth_error", "The turn could not be authorized.");
          return;
        }
        if (signal?.aborted) break;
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
              yield { event: "text-delta", data: { content: text } };
              continue;
            }

            if (chunk.type === "tool-call") {
              const data = asRecord(chunk.delta) ?? {};
              const call = normalizeToolCall({ id: data.id, source_id: data.source_id, name: data.name, arguments: data.arguments,
                invalid_arguments: data.invalid_arguments });
              if (!call?.id.trim() || calls.has(call.id)) {
                yield createErrorEvent("provider_error", "The model returned a missing or repeated tool call identity.");
                return;
              }
              if (!call.source_id && configuredTools.filter(tool => tool.name === call.name).length > 1) {
                yield createErrorEvent("provider_error", "The model returned an ambiguous tool without a source identity.");
                return;
              }
              call.source_id ??= sourceIdForToolName(call.name, configuredTools);
              calls.set(call.id, call);
              yield { event: "tool-call", data: { ...call } };
              continue;
            }

            yield createErrorEvent("provider_error", "The model returned an unsupported completion event.");
            return;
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
            const value = { error: failure };
            const errorCode = failure === "auth_unavailable" ? failure
              : ["unauthorized", "approval_denied", "scope_violation"].includes(failure) ? "not_permitted" : "tool_error";
            messages.push({ role: "tool", tool_call_id: toolCallId,
              content: [{ type: "tool_result", tool_call_id: toolCallId, result: value, is_error: true }] });
            yield {
              event: "tool-result",
              tool_result_value: value,
              data: { id: toolCallId, source_id: call.source_id, name: toolName, error: failure, error_code: errorCode, ...approvalFields }
            };
            continue;
          }

          const value = result.output ?? null;
          messages.push({
            role: "tool",
            tool_call_id: toolCallId,
            content: [{ type: "tool_result", tool_call_id: toolCallId, result: value }]
          });

          yield {
            event: "tool-result",
            tool_result_value: value,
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
  const active = new Map<string, AbortController>();
  const finished = new Set<string>();

  async function* chat(request: AgentLoopChatHandlerRequest): AsyncGenerator<AgentLoopStreamEvent> {
    const method = typeof request?.method === "string" ? request.method.toUpperCase() : "";
    if (method !== "POST" || request?.path !== "/agent-loop/chat") {
      yield createErrorEvent("provider_error", "Invalid Agent Loop chat endpoint request.");
      return;
    }

    if (!config.verify_auth_context && !hasActorHeaders(request.headers)) {
      yield createErrorEvent("provider_error", "Missing required Agent Loop actor headers.");
      return;
    }

    if (!request?.body || !Array.isArray(request.body.messages) || !hasCorrelationId(request.body)) {
      yield createErrorEvent("provider_error", "Invalid Agent Loop chat request payload.");
      return;
    }

    const authContext = asRecord(request.body.auth_context);
    const actor = asRecord(authContext?.actor);
    const actorId = typeof actor?.id === "string" ? actor.id : "";
    const actorHeader = readHeaderValue(request.headers, "X-Actor-ID");
    const actorPermissions = readHeaderValue(request.headers, "X-Actor-Permissions");
    const expiresAt = authContext?.expires_at;
    if (
      typeof request.body.model !== "string" || request.body.model.trim().length === 0 ||
      typeof request.body.provider !== "string" || request.body.provider.trim().length === 0
    ) {
      yield createErrorEvent("provider_error", "Invalid model or provider.");
      return;
    }
    const correlationId = request.body.metadata.correlation_id;
    if (
      !actorId.trim() || (actorHeader !== undefined && actorId !== actorHeader) || authContext?.correlation_id !== correlationId ||
      (expiresAt !== undefined && !(typeof expiresAt === "string" && Date.parse(expiresAt) > Date.now())) ||
      (config.verify_auth_context && !config.verify_auth_context(authContext))
    ) {
      yield createErrorEvent("auth_error", "Invalid authenticated actor context.");
      return;
    }
    if (active.has(correlationId) || finished.has(correlationId)) {
      yield createErrorEvent("auth_error", "This request identity was already used.");
      return;
    }
    const { correlation_id, conversation_id, trigger, client_context } = request.body.metadata;
    const bodyWithActorMetadata: AgentLoopChatRequest = {
      ...request.body,
      metadata: {
        correlation_id, conversation_id, trigger, client_context, actor_id: actorId,
        ...(!config.verify_auth_context ? { actor_permissions: parseActorPermissionsHeader(actorPermissions) } : {})
      }
    };

    const controller = new AbortController();
    const signal = request.signal ? combineAbortSignals([request.signal, controller.signal]) : controller.signal;
    active.set(correlationId, controller);
    try {
      let loop: AgentLoop;
      try {
        signal.throwIfAborted();
        if (config.authorize_turn && !await config.authorize_turn(authContext)) {
          yield createErrorEvent("auth_error", "The turn could not be authorized.");
          return;
        }
        signal.throwIfAborted();
        const loaded = config.load_tools ? await config.load_tools(signal, authContext) : undefined;
        loop = createAgentLoop(loaded ? { ...config, ...loaded } : config);
      } catch (error) {
        if (signal.aborted) {
          yield createErrorEvent("auth_error", "The active turn was cancelled.");
          return;
        }
        emitAuditLog({
          category: "agent-loop",
          action: "tool_source_discovery_error",
          outcome: "failure",
          correlation_id: correlationId,
          diagnostics: toErrorDiagnostics(error)
        });
        yield createErrorEvent("tool_error", "Configured tool source is unavailable.");
        return;
      }
      yield* loop.run(bodyWithActorMetadata, signal);
    } finally {
      active.delete(correlationId);
      finished.add(correlationId);
      if (finished.size > 4096) {
        const oldest = finished.values().next().value;
        if (oldest !== undefined) finished.delete(oldest);
      }
    }
  }

  return {
    context_limits: config.context_limits ?? config.model_adapter.context_limits ?? DEFAULT_CONTEXT_LIMITS,
    async *handle(request) {
      const events = chat(request);
      for await (const { event, data, ...metadata } of events) {
        const terminal = event === "error" || event === "done";
        if (terminal) await events.return(undefined);
        yield { ...metadata, event, data: { ...data, _event_type: event,
          ...(event === "error" && hasCorrelationId(request?.body)
            ? { correlation_id: request.body.metadata.correlation_id } : {}) } };
        if (terminal) return;
      }
    },
    cancel(request) {
      const body = asRecord(request?.body);
      const id = body?.correlation_id;
      const reason = body?.reason;
      if (request?.method !== "POST" || request.path !== "/agent-loop/cancel" || typeof id !== "string" || !id.trim() ||
          !body || Object.keys(body).length !== 2 ||
          (reason !== "auth_revoked" && reason !== "client_cancelled" && reason !== "system_shutdown")) {
        return { status: 400, body: { code: "invalid_request", message: "Invalid Agent Loop cancellation request." } };
      }
      const controller = active.get(id);
      if (controller && !controller.signal.aborted) {
        controller.abort(reason);
        emitAuditLog({ category: "loop", action: "cancel_requested", outcome: "cancelled",
          correlation_id: id, details: { reason } });
      }
      return { status: 202, body: {
        correlation_id: id, status: controller ? "accepted" : finished.has(id) ? "already_finished" : "not_found"
      } };
    }
  };
}

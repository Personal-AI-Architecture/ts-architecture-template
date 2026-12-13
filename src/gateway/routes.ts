declare const require: (id: string) => any;

const crypto = require("crypto") as {
  randomUUID?: () => string;
  randomBytes(size: number): { toString(encoding: string): string };
};

import {
  type AgentLoopCancelRequest,
  type AgentLoopCancelResponse,
  type AgentLoopActorHeaders,
  type AgentLoopChatRequest,
  type AgentLoopStreamEvent,
  type AuthContext,
  type CanonicalMessage,
  type ContentPart,
  type GatewayPublicMessageRequest,
  type GatewayStreamEvent,
  type ToolDefinition
} from "../types/contracts";
import { contextCost, DEFAULT_CONTEXT_LIMITS, modelLimit, selectCompleteTurns, type ContextLimits } from "../types/context";
import { AuditUnavailableError, emitAuditLog } from "../types/audit";
import { parseMemoryJson, stringifyMemoryJson } from "../types/json";
import { toErrorDiagnostics, toSafeClientMessage } from "../types/safety";
import { GatewayConversationNotFoundError, type GatewayConversationStore, type GatewayTurnOutcome } from "./conversation-store";
import { createTurnQueue, releaseOnStreamEnd } from "./turn-queue";

export interface GatewayAgentLoopHandlerRequest {
  method: string;
  path: string;
  headers?: Record<string, string | string[] | undefined>;
  body: AgentLoopChatRequest;
  signal?: AbortSignal;
}

export interface GatewayAgentLoopHandler {
  readonly context_limits?: ContextLimits;
  handle(request: GatewayAgentLoopHandlerRequest): AsyncGenerator<AgentLoopStreamEvent>;
  cancel?(request: AgentLoopCancelRequest): AgentLoopCancelResponse | Promise<AgentLoopCancelResponse>;
}

export interface GatewayRouteRequest {
  method: string;
  path: string;
  headers?: Record<string, string | string[] | undefined>;
  body?: unknown;
  auth_context?: AuthContext;
  auth_signal?: AbortSignal;
  signal?: AbortSignal;
}

export interface GatewayRouteResponse {
  status: number;
  headers: Record<string, string>;
  body?: unknown;
  stream?: AsyncGenerator<GatewayStreamEvent>;
}

export interface GatewayRoutes {
  handle(request: GatewayRouteRequest): Promise<GatewayRouteResponse>;
}

export interface GatewayRoutesConfig {
  conversation_store: GatewayConversationStore;
  agent_loop_handler: GatewayAgentLoopHandler;
  current_model?: () => string;
  current_provider?: () => string;
  current_selection?: () => Promise<{
    model: string;
    provider: string;
    unavailable?: boolean;
    selection_id?: string;
    disclosure?: { destination: string; location: "local" | "remote"; message: string };
  }>;
  context_limits?: ContextLimits;
  context_tools?: ToolDefinition[];
  require_auth_context?: boolean;
}

const STREAM_HEADERS: Record<string, string> = {
  "Content-Type": "text/event-stream",
  "Cache-Control": "no-cache",
  Connection: "keep-alive"
};

function createIdentifier(prefix: string): string {
  const uuid = typeof crypto.randomUUID === "function" ? crypto.randomUUID() : undefined;
  if (uuid) {
    return `${prefix}_${uuid}`;
  }
  const random = crypto.randomBytes(10).toString("hex");
  return `${prefix}_${Date.now().toString(36)}_${random}`;
}

function isObjectLike(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function isAbsoluteUri(value: unknown): boolean {
  if (typeof value !== "string" || /\s/.test(value)) return false;
  try {
    new URL(value);
    return true;
  } catch {
    return false;
  }
}

function normalizeMethod(value: string | undefined): string {
  return typeof value === "string" ? value.trim().toUpperCase() : "";
}

function findHeaderValue(
  headers: Record<string, string | string[] | undefined> | undefined,
  name: string
): string | undefined {
  if (!headers) {
    return undefined;
  }

  const target = name.toLowerCase();
  for (const [key, value] of Object.entries(headers)) {
    if (key.toLowerCase() !== target) {
      continue;
    }

    if (Array.isArray(value)) {
      const first = value.find((entry) => typeof entry === "string" && entry.trim().length > 0);
      if (first) {
        return first.trim();
      }
      continue;
    }

    if (typeof value === "string" && value.trim().length > 0) {
      return value.trim();
    }
  }

  return undefined;
}

function extractActorHeaders(
  headers: Record<string, string | string[] | undefined> | undefined
): AgentLoopActorHeaders | null {
  const actorId = findHeaderValue(headers, "X-Actor-ID");
  const actorPermissions = findHeaderValue(headers, "X-Actor-Permissions");

  if (!actorId || !actorPermissions) {
    return null;
  }

  return {
    "X-Actor-ID": actorId,
    "X-Actor-Permissions": actorPermissions
  };
}

function messageRoutePathConversationId(pathname: string): string | null {
  const match = /^\/conversations\/([^/]+)\/messages$/.exec(pathname);
  if (!match) {
    return null;
  }

  try {
    const decoded = decodeURIComponent(match[1]);
    return decoded.trim().length > 0 ? decoded : null;
  } catch {
    return null;
  }
}

function conversationDetailPathConversationId(pathname: string): string | null {
  const match = /^\/conversations\/([^/]+)$/.exec(pathname);
  if (!match) {
    return null;
  }

  try {
    const decoded = decodeURIComponent(match[1]);
    return decoded.trim().length > 0 ? decoded : null;
  } catch {
    return null;
  }
}

function parsePublicMessageRequest(
  body: unknown
): { ok: true; value: GatewayPublicMessageRequest } | { ok: false; message: string } {
  if (!isObjectLike(body)) {
    return {
      ok: false,
      message: "Public message request must be an object with content and metadata."
    };
  }

  if (Object.prototype.hasOwnProperty.call(body, "messages")) {
    return {
      ok: false,
      message: "Public message request must not include a messages array."
    };
  }

  const keys = Object.keys(body);
  const allowedKeys = new Set(["content", "metadata"]);
  for (const key of keys) {
    if (!allowedKeys.has(key)) {
      return {
        ok: false,
        message: `Unexpected request field: ${key}.`
      };
    }
  }

  const content = body.content;
  if (!Array.isArray(content) || content.length === 0 || content.some((part) => {
    if (!isObjectLike(part)) return true;
    if ("extensions" in part && !isObjectLike(part.extensions)) return true;
    const allowed = part.type === "text"
      ? new Set(["type", "text", "extensions"])
      : part.type === "image" || part.type === "file"
        ? new Set(["type", "url", "name", "mime_type", "extensions"])
        : null;
    if (!allowed || Object.keys(part).some((key) => !allowed.has(key))) return true;
    if (part.type === "text") return typeof part.text !== "string";
    if (part.type === "image" || part.type === "file") {
      return !isAbsoluteUri(part.url) ||
        ("name" in part && typeof part.name !== "string") ||
        ("mime_type" in part && typeof part.mime_type !== "string");
    }
    return true;
  })) {
    return {
      ok: false,
      message: "Public message request content must be a non-empty array of content parts."
    };
  }

  const metadata = body.metadata;
  if (metadata !== undefined && !isObjectLike(metadata)) {
    return {
      ok: false,
      message: "Public message request metadata must be an object when provided."
    };
  }

  return {
    ok: true,
    value: {
      content: content as GatewayPublicMessageRequest["content"],
      ...(metadata ? { metadata: { ...metadata } } : {})
    }
  };
}

function createJsonResponse(status: number, body: unknown): GatewayRouteResponse {
  return {
    status,
    headers: {
      "Content-Type": "application/json"
    },
    body
  };
}

function toSafeErrorEvent(message: string, code = "provider_error"): GatewayStreamEvent {
  return {
    event: "error",
    data: {
      _event_type: "error",
      code,
      message: toSafeClientMessage(message, "Model provider failed to complete the stream.")
    }
  };
}

const AGENT_LOOP_ERROR_CODES = new Set([
  "provider_error", "model_unavailable", "capability_unsupported", "auth_error",
  "tool_error", "context_overflow", "context_limit_unknown", "agent_loop_unavailable"
]);

function classifyStorageError(error: unknown, message: string): { status: number; code: string; message: string } {
  if (error instanceof AuditUnavailableError) throw error;
  if (error instanceof GatewayConversationNotFoundError) {
    return { status: 404, code: "conversation_not_found", message: error.message };
  }
  if (isObjectLike(error) && error.error_code === "memory_conflict") {
    return { status: 409, code: "memory_conflict", message: "Conversation storage changed before the write could complete." };
  }
  return { status: 503, code: "storage_error", message };
}

function cloneEventData(data: unknown): Record<string, unknown> | undefined {
  if (!isObjectLike(data)) {
    return undefined;
  }
  return { ...data };
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return undefined;
  }
  return value as Record<string, unknown>;
}

function pickApprovalData(data: Record<string, unknown> | undefined): {
  approval_request?: Record<string, unknown>;
  approval_result?: Record<string, unknown>;
} {
  if (!data) {
    return {};
  }

  const approvalRequest = asRecord(data.approval_request);
  const approvalResult = asRecord(data.approval_result);

  return {
    ...(approvalRequest ? { approval_request: approvalRequest } : {}),
    ...(approvalResult ? { approval_result: approvalResult } : {})
  };
}

function stripApprovalData(data: Record<string, unknown> | undefined): Record<string, unknown> | undefined {
  if (!data) {
    return undefined;
  }

  const { approval_request: _approvalRequest, approval_result: _approvalResult, ...rest } = data;
  return rest;
}

function appendTextPart(parts: ContentPart[], text: string): void {
  if (text.length === 0) {
    return;
  }
  const previous = parts[parts.length - 1];
  if (previous?.type === "text") {
    previous.text += text;
    return;
  }
  parts.push({ type: "text", text });
}

function parseToolResultOutput(value: unknown): unknown {
  if (typeof value !== "string") {
    return value;
  }
  try {
    return parseMemoryJson(value);
  } catch {
    return value;
  }
}

export function createGatewayRoutes(config: GatewayRoutesConfig): GatewayRoutes {
  if (!config?.conversation_store) {
    throw new Error("Gateway routes require a conversation store.");
  }
  if (!config?.agent_loop_handler) {
    throw new Error("Gateway routes require an Agent Loop handler.");
  }
  const turns = createTurnQueue();

  async function routeMessage(
    request: GatewayRouteRequest,
    requestedConversationId?: string
  ): Promise<GatewayRouteResponse> {
    const parsed = parsePublicMessageRequest(request.body);
    if (!parsed.ok) {
      return createJsonResponse(400, {
        code: "invalid_request",
        message: parsed.message
      });
    }

    const actorHeaders = extractActorHeaders(request.headers);
    if (!actorHeaders) {
      return createJsonResponse(401, {
        code: "missing_actor_headers",
        message: "Missing required actor headers."
      });
    }
    if ((config.require_auth_context || request.auth_context) &&
        request.auth_context?.actor.id !== actorHeaders["X-Actor-ID"]) {
      return createJsonResponse(401, {
        code: "unauthenticated",
        message: "Missing or invalid authenticated actor context."
      });
    }
    if (request.signal?.aborted) {
      return createJsonResponse(403, { code: "auth_error", message: "The active turn was cancelled." });
    }

    let release = requestedConversationId ? await turns.acquire(requestedConversationId, request.signal) : undefined;
    try {
      if (request.signal?.aborted) {
        return createJsonResponse(403, { code: "auth_error", message: "The active turn was cancelled." });
      }
      if (requestedConversationId && !release) {
        return createJsonResponse(409, { code: "queue_full", message: "This conversation already has pending turns." });
      }
      const response = await prepareMessage(request, parsed.value, actorHeaders, requestedConversationId, (id) => {
        release = turns.reserve(id);
      });
      if (response.stream && release) {
        response.stream = releaseOnStreamEnd(response.stream, release, request.signal, request.auth_signal);
        release = undefined;
      }
      return response;
    } finally {
      release?.();
    }
  }

  async function prepareMessage(
    request: GatewayRouteRequest,
    parsed: GatewayPublicMessageRequest,
    actorHeaders: AgentLoopActorHeaders,
    requestedConversationId: string | undefined,
    reserveNew: (conversationId: string) => void
  ): Promise<GatewayRouteResponse> {
    const requestMetadata = parsed.metadata ?? {};
    let selectedModel: string;
    let selectedProvider: string;
    let disclosureHeaders: Record<string, string> = {};
    try {
      const selection = config.current_selection
        ? await config.current_selection()
        : { model: config.current_model?.() ?? "mock", provider: config.current_provider?.() ?? "local" };
      selectedModel = selection.model;
      selectedProvider = selection.provider;
      if (("unavailable" in selection && selection.unavailable) || !selectedModel.trim() || !selectedProvider.trim()) {
        return createJsonResponse(503, {
          code: "model_unavailable",
          message: "The selected model is unavailable through the selected provider."
        });
      }
      const confirmedSelection = findHeaderValue(request.headers, "If-PAA-Model-Selection");
      if (confirmedSelection !== undefined &&
          (!("selection_id" in selection) || confirmedSelection !== selection.selection_id)) {
        return createJsonResponse(409, {
          code: "model_selection_changed",
          message: "The model destination changed. Review the current disclosure before sending this message."
        });
      }
      if ("disclosure" in selection && selection.disclosure) {
        disclosureHeaders = {
          "X-PAA-Model-Destination": selection.disclosure.destination,
          "X-PAA-Model-Location": selection.disclosure.location,
          "X-PAA-Model-Disclosure": selection.disclosure.message
        };
      }
    } catch {
      return createJsonResponse(503, {
        code: "selection_unavailable",
        message: "Current model and provider preferences are unavailable."
      });
    }
    const limit = modelLimit(config.context_limits ?? config.agent_loop_handler.context_limits ?? DEFAULT_CONTEXT_LIMITS, selectedProvider, selectedModel);
    if (limit === null) {
      return createJsonResponse(503, {
        code: "context_limit_unknown",
        message: "No safe context limit for selected provider and model."
      });
    }
    const correlationId = request.auth_context?.correlation_id ?? createIdentifier("corr");
    const actorId = actorHeaders["X-Actor-ID"];
    const contextTools = config.context_tools ?? [];
    if (contextCost([{ role: "user", content: parsed.content }], contextTools) > limit) {
      return createJsonResponse(422, {
        code: "context_overflow",
        message: "Current message exceeds the selected model context window."
      });
    }
    function reportStorageError(error: unknown, message: string) {
      const failure = classifyStorageError(error, message);
      if (failure.status !== 404) {
        emitAuditLog({
          category: "gateway", action: "storage_failure", outcome: "failure",
          correlation_id: correlationId, actor_id: actorId, diagnostics: toErrorDiagnostics(error)
        });
      }
      return failure;
    }
    let turn;
    try {
      request.signal?.throwIfAborted();
      turn = await config.conversation_store.startTurn(
        requestedConversationId, parsed.content, parsed.metadata, request.signal, reserveNew
      );
    } catch (error) {
      if (request.signal?.aborted) {
        return createJsonResponse(403, { code: "auth_error", message: "The active turn was cancelled." });
      }
      const { status, ...failure } = reportStorageError(error, "The message could not be saved in conversation storage.");
      return createJsonResponse(status, failure);
    }
    const conversationId = turn.conversation_id;
    const selection = selectCompleteTurns(turn.messages, contextTools, limit, turn.incomplete_turns);
    if (!selection) {
      return createJsonResponse(422, {
        code: "context_overflow",
        message: "Current message exceeds the selected model context window."
      });
    }

    const agentLoopRequest: GatewayAgentLoopHandlerRequest = {
      method: "POST",
      path: "/agent-loop/chat",
      signal: request.signal,
      headers: {
        "X-Actor-ID": actorHeaders["X-Actor-ID"],
        "X-Actor-Permissions": actorHeaders["X-Actor-Permissions"]
      },
      body: {
        messages: selection.messages,
        model: selectedModel,
        provider: selectedProvider,
        auth_context: request.auth_context ?? {
          actor: { id: actorHeaders["X-Actor-ID"], type: "owner", display_name: actorHeaders["X-Actor-ID"], status: "active", created: new Date().toISOString() },
          authentication_id: createIdentifier("authn"),
          authenticated_at: new Date().toISOString(),
          correlation_id: correlationId
        },
        metadata: {
          correlation_id: correlationId,
          conversation_id: conversationId,
          client_context: requestMetadata
        }
      }
    };
    const userMessageId = turn.message_id;
    const legacyChat = request.path.split("?", 1)[0] === "/chat";

    const stream = (async function* streamGatewayEvents(): AsyncGenerator<GatewayStreamEvent> {
      const pendingMessages: CanonicalMessage[] = [];
      let assistantParts: ContentPart[] = [];
      let agentLoopResponded = false;
      const pendingCalls = new Map<string, Extract<ContentPart, { type: "tool_call" }>>();
      const finishedCalls = new Set<string>();
      let toolResultsStarted = false;

      function flushAssistantMessage(): void {
        if (assistantParts.length === 0) return;
        const toolCalls = assistantParts.flatMap((part) =>
          part.type === "tool_call" ? [{ id: part.id, source_id: part.source_id, name: part.name, arguments: part.arguments }] : []);
        pendingMessages.push({
          role: "assistant",
          content: [...assistantParts],
          ...(toolCalls.length > 0 ? { tool_calls: toolCalls } : {})
        });
        assistantParts = [];
      }

      async function persistTurn(outcome: GatewayTurnOutcome) {
        request.signal?.throwIfAborted();
        return config.conversation_store.finishTurn(
          conversationId,
          userMessageId,
          pendingMessages,
          outcome,
          { model: selectedModel, provider: selectedProvider },
          request.signal
        );
      }

      function cancellationEvent(): GatewayStreamEvent {
        emitAuditLog({ category: "gateway", action: "turn_cancelled", outcome: "cancelled",
          correlation_id: correlationId, actor_id: actorId });
        return { event: "error", data: { _event_type: "error", code: "auth_error", correlation_id: correlationId,
          message: "The active turn was cancelled." } };
      }

      async function failTurn(event: GatewayStreamEvent): Promise<GatewayStreamEvent> {
        if (request.signal?.aborted) return cancellationEvent();
        flushAssistantMessage();
        const rawCode = event.data?.code;
        const rawCapability = event.data?.capability;
        const capability = typeof rawCapability === "string" && rawCapability.trim() ? rawCapability : undefined;
        const code = typeof rawCode === "string" && AGENT_LOOP_ERROR_CODES.has(rawCode) &&
          (rawCode !== "capability_unsupported" || capability) ? rawCode : "provider_error";
        const message = toSafeClientMessage(event.data?.message, "Model provider failed to complete the stream.");
        try {
          await persistTurn({ status: "failed", code, message });
          return {
            event: "error",
            data: { _event_type: "error", code, message, correlation_id: correlationId,
              ...(code === "capability_unsupported" ? { capability } : {}) }
          };
        } catch (error) {
          if (request.signal?.aborted) return cancellationEvent();
          const storage = reportStorageError(error, "The failed reply could not be saved in conversation storage.");
          return toSafeErrorEvent(storage.message, storage.code);
        }
      }

      function cancelAgentLoop() {
        const reason = request.auth_signal?.aborted ? "auth_revoked" : "client_cancelled";
        try {
          const acknowledgement = config.agent_loop_handler.cancel?.({
            method: "POST", path: "/agent-loop/cancel",
            body: { correlation_id: correlationId, reason }
          });
          void Promise.resolve(acknowledgement).catch(() => {});
        } catch {
          // The same-process AbortSignal still reaches the Agent Loop and storage.
        }
      }
      request.signal?.addEventListener("abort", cancelAgentLoop, { once: true });
      try {
        request.signal?.throwIfAborted();
        if (selection.omitted_turn_count > 0) {
          yield {
            event: "context_notice",
            data: {
              _event_type: "context_notice",
              action: "omitted",
              omitted_turn_count: selection.omitted_turn_count,
              message: "Some earlier turns were omitted from this reply's working context."
            }
          };
        }
        for await (const agentLoopEvent of config.agent_loop_handler.handle(agentLoopRequest)) {
          request.signal?.throwIfAborted();
          agentLoopResponded = true;
          if (agentLoopEvent.event === "approval-request" || agentLoopEvent.event === "approval-result") {
            yield {
              event: agentLoopEvent.event,
              data: { ...cloneEventData(agentLoopEvent.data), _event_type: agentLoopEvent.event }
            };
            continue;
          }
          if (agentLoopEvent.event === "error") {
            yield await failTurn({ event: "error", data: stripApprovalData(cloneEventData(agentLoopEvent.data)) });
            return;
          }
          if (agentLoopEvent.event === "text-delta") {
            const data = cloneEventData(agentLoopEvent.data) ?? {};
            if (toolResultsStarted && pendingCalls.size > 0) {
              yield await failTurn(toSafeErrorEvent("The Agent Loop resumed before all tool results arrived."));
              return;
            }
            const text = typeof data.text === "string" ? data.text : typeof data.content === "string" ? data.content : "";
            appendTextPart(assistantParts, text);
            yield {
              event: "text-delta",
              data: {
                ...data,
                _event_type: "text-delta",
                content: text
              }
            };
            continue;
          }

          if (
            agentLoopEvent.event === "tool-call" ||
            agentLoopEvent.event === "tool-result"
          ) {
            const data = cloneEventData(agentLoopEvent.data);
            if (agentLoopEvent.event === "tool-call") {
              const id = typeof data?.id === "string" ? data.id : "";
              const sourceId = typeof data?.source_id === "string" ? data.source_id : "";
              const name = typeof data?.name === "string" ? data.name : "";
              if (!id.trim() || !sourceId.trim() || !name.trim() || !isObjectLike(data?.arguments) ||
                  finishedCalls.has(id) || pendingCalls.has(id) || (toolResultsStarted && pendingCalls.size > 0)) {
                yield await failTurn(toSafeErrorEvent("The Agent Loop returned an invalid tool call."));
                return;
              }
              const part = { type: "tool_call" as const, id, source_id: sourceId, name, arguments: data.arguments };
              pendingCalls.set(id, part);
              assistantParts.push(part);
            }
            if (agentLoopEvent.event === "tool-result") {
              const id = typeof data?.id === "string" ? data.id : "";
              const call = pendingCalls.get(id);
              const isError = typeof data?.error === "string" && data.error.length > 0;
              const hasOutput = typeof data?.output === "string";
              const mismatchedCall = !call ||
                (data?.source_id !== undefined && data.source_id !== call.source_id) ||
                (data?.name !== undefined && data.name !== call.name);
              if (!legacyChat && (mismatchedCall || isError === hasOutput)) {
                yield await failTurn(toSafeErrorEvent("The Agent Loop returned an invalid or unmatched tool result."));
                return;
              }
              pendingCalls.delete(id);
              finishedCalls.add(id);
              toolResultsStarted = pendingCalls.size > 0;
              flushAssistantMessage();
              if (data && id) {
                const result = Object.prototype.hasOwnProperty.call(agentLoopEvent, "tool_result_value")
                  ? agentLoopEvent.tool_result_value
                  : isError ? data.error : parseToolResultOutput(data.output);
                pendingMessages.push({
                  role: "tool",
                  tool_call_id: id,
                  content: [{
                    type: "tool_result",
                    tool_call_id: id,
                    result,
                    ...(isError ? { is_error: true } : {})
                  }]
                });
              }
              const approvals = legacyChat ? pickApprovalData(data) : {};
              if (approvals.approval_request) {
                yield {
                  event: "approval-request",
                  data: { ...approvals.approval_request, _event_type: "approval-request" }
                };
              }
              if (approvals.approval_result) {
                yield {
                  event: "approval-result",
                  data: { ...approvals.approval_result, _event_type: "approval-result" }
                };
              }
            }
            const publicData = stripApprovalData(data);
            yield {
              event: agentLoopEvent.event,
              data: { ...(publicData ?? {}), _event_type: agentLoopEvent.event }
            };
            continue;
          }

          if (agentLoopEvent.event === "done") {
            if (pendingCalls.size > 0) {
              yield await failTurn(toSafeErrorEvent("The Agent Loop ended before all tool results arrived."));
              return;
            }
            if (!assistantParts.some(part => part.type === "text" && part.text.trim())) {
              yield await failTurn(toSafeErrorEvent("The Agent Loop ended without an assistant reply."));
              return;
            }
            flushAssistantMessage();
            let result;
            try {
              result = await persistTurn({ status: "completed" });
            } catch (error) {
              if (request.signal?.aborted) {
                yield cancellationEvent();
                return;
              }
              const storage = reportStorageError(error, "The assistant reply could not be saved in conversation storage.");
              yield toSafeErrorEvent(storage.message, storage.code);
              return;
            }
            yield {
              event: "done",
              data: {
                ...(cloneEventData(agentLoopEvent.data) ?? {}),
                _event_type: "done",
                finish_reason:
                  typeof agentLoopEvent.data?.finish_reason === "string" && agentLoopEvent.data.finish_reason.length > 0
                    ? agentLoopEvent.data.finish_reason
                    : "stop",
                message_id: result.message_ids[result.message_ids.length - 1]
              }
            };
            return;
          }
        }

        yield await failTurn(toSafeErrorEvent("The model stream ended before completion."));
      } catch (error) {
        if (request.signal?.aborted) {
          yield cancellationEvent();
          return;
        }
        if (error instanceof AuditUnavailableError) throw error;
        emitAuditLog({
          category: "gateway",
          action: "stream_failure",
          outcome: "failure",
          correlation_id: correlationId,
          actor_id: actorId,
          diagnostics: toErrorDiagnostics(error)
        });
        const failure = agentLoopResponded
          ? toSafeErrorEvent("The Agent Loop stopped before completing the reply.")
          : toSafeErrorEvent("The Agent Loop is unavailable.", "agent_loop_unavailable");
        yield await failTurn(failure);
      } finally {
        request.signal?.removeEventListener("abort", cancelAgentLoop);
      }
    })();

    return {
      status: 200,
      headers: {
        ...STREAM_HEADERS,
        ...disclosureHeaders,
        "X-Conversation-ID": conversationId
      },
      stream
    };
  }

  return {
    async handle(request: GatewayRouteRequest): Promise<GatewayRouteResponse> {
      const method = normalizeMethod(request?.method);
      const path = typeof request?.path === "string" ? request.path : "";
      const routePath = path.split("?", 1)[0];

      if (method === "POST" && (routePath === "/conversations/messages" || routePath === "/chat")) {
        return routeMessage(request);
      }

      if (method === "GET" && routePath === "/conversations") {
        const query = new URLSearchParams(path.includes("?") ? path.slice(path.indexOf("?") + 1) : "");
        const limit = query.has("limit") ? Number(query.get("limit")) : 20;
        const offset = query.has("offset") ? Number(query.get("offset")) : 0;
        const from = query.get("from");
        const to = query.get("to");
        if (!Number.isInteger(limit) || limit < 1 || limit > 100 || !Number.isInteger(offset) || offset < 0 ||
            (from !== null && Number.isNaN(Date.parse(from))) || (to !== null && Number.isNaN(Date.parse(to)))) {
          return createJsonResponse(400, { code: "invalid_request", message: "Invalid conversation filter." });
        }
        const conversations = await config.conversation_store.listConversations();
        const search = (query.get("search") ?? "").toLowerCase();
        const filtered = [];
        for (const conversation of conversations) {
          if (from !== null && Date.parse(conversation.created_at) < Date.parse(from)) continue;
          if (to !== null && Date.parse(conversation.created_at) > Date.parse(to)) continue;
          if (search) {
            const detail = await config.conversation_store.getConversationDetail(conversation.id);
            if (!detail || !stringifyMemoryJson(detail.messages).toLowerCase().includes(search)) continue;
          }
          filtered.push(conversation);
        }
        return createJsonResponse(200, {
          conversations: filtered.slice(offset, offset + limit),
          total: filtered.length,
          limit,
          offset
        });
      }

      const detailConversationId = conversationDetailPathConversationId(routePath);
      if (method === "GET" && detailConversationId) {
        const detail = await config.conversation_store.getConversationDetail(detailConversationId);
        if (!detail) {
          return createJsonResponse(404, {
            code: "conversation_not_found",
            message: `Conversation ${detailConversationId} was not found.`
          });
        }
        return createJsonResponse(200, detail);
      }

      const messageConversationId = messageRoutePathConversationId(routePath);
      if (method === "POST" && messageConversationId) {
        return routeMessage(request, messageConversationId);
      }

      return createJsonResponse(404, {
        code: "not_found",
        message: "Gateway route not found."
      });
    }
  };
}

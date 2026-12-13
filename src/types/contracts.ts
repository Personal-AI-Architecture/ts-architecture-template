export type MessageRole = "system" | "user" | "assistant" | "tool";

export type ContentPart =
  | { type: "text"; text: string; extensions?: Record<string, unknown> }
  | { type: "image" | "file"; url: string; name?: string; mime_type?: string; extensions?: Record<string, unknown> }
  | { type: "tool_call"; id: string; source_id: string; name: string; arguments: Record<string, unknown>; extensions?: Record<string, unknown> }
  | { type: "tool_result"; tool_call_id: string; result: unknown; is_error?: boolean; extensions?: Record<string, unknown> };

export interface ToolCall {
  id: string;
  name: string;
  arguments: Record<string, unknown>;
  source_id?: string;
  /** Internal marker retained only when a legacy provider payload was malformed. */
  invalid_arguments?: boolean;
}

export interface BaseMessage {
  role: MessageRole;
  content: string | ContentPart[];
}

export interface SystemMessage extends BaseMessage {
  role: "system";
}

export interface UserMessage extends BaseMessage {
  role: "user";
}

export interface AssistantMessage extends BaseMessage {
  role: "assistant";
  tool_calls?: ToolCall[];
}

export interface ToolMessage extends BaseMessage {
  role: "tool";
  tool_call_id: string;
}

export type CanonicalMessage =
  | SystemMessage
  | UserMessage
  | AssistantMessage
  | ToolMessage;

export interface ToolDefinition {
  name: string;
  description: string;
  parameters: Record<string, unknown>;
  source?: string;
  source_kind?: string;
  category?: "always-send" | "discoverable";
  mutates_state?: boolean;
  required_permissions?: string[];
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return undefined;
  }
  return value as Record<string, unknown>;
}

function parseArguments(value: unknown): { arguments: Record<string, unknown>; invalid: boolean } {
  const record = asRecord(value);
  if (record) {
    return { arguments: record, invalid: false };
  }

  if (typeof value === "string") {
    try {
      const parsed = JSON.parse(value);
      const parsedRecord = asRecord(parsed);
      return parsedRecord ? { arguments: parsedRecord, invalid: false } : { arguments: {}, invalid: true };
    } catch {
      return { arguments: {}, invalid: true };
    }
  }

  return { arguments: {}, invalid: false };
}

/** Accepts PAA tool definitions and legacy OpenAI-shaped template inputs. */
export function normalizeToolDefinition(value: unknown): ToolDefinition | undefined {
  const record = asRecord(value);
  if (!record) {
    return undefined;
  }

  const legacyFunction = asRecord(record.function);
  const source = legacyFunction ?? record;
  const name = typeof source.name === "string" ? source.name.trim() : "";
  const description = typeof source.description === "string" ? source.description : "";
  const parameters = asRecord(source.parameters) ?? {};
  const canonicalSource = asRecord(record.source);
  const canonicalSourceId = typeof canonicalSource?.id === "string" ? canonicalSource.id.trim() : "";
  const canonicalSourceKind = typeof canonicalSource?.kind === "string" ? canonicalSource.kind.trim() : "";
  if (!name) {
    return undefined;
  }

  return {
    name,
    description,
    parameters,
    ...(canonicalSourceId && canonicalSourceKind
      ? { source: canonicalSourceId, source_kind: canonicalSourceKind }
      : typeof record.source === "string" ? { source: record.source } : {}),
    ...(typeof record.source_kind === "string" && record.source_kind.trim() ? { source_kind: record.source_kind.trim() } : {}),
    ...(record.category === "always-send" || record.category === "discoverable"
      ? { category: record.category }
      : {}),
    ...(record.mutates_state === true ? { mutates_state: true } : {}),
    ...(Array.isArray(record.required_permissions)
      ? { required_permissions: record.required_permissions.filter((item): item is string => typeof item === "string") }
      : {})
  };
}

/** Accepts PAA tool calls and legacy OpenAI-shaped provider inputs. */
export function normalizeToolCall(value: unknown): ToolCall | undefined {
  const record = asRecord(value);
  if (!record || typeof record.id !== "string") {
    return undefined;
  }

  const legacyFunction = asRecord(record.function);
  const source = legacyFunction ?? record;
  const name = typeof source.name === "string" ? source.name.trim() : "";
  if (!name) {
    return undefined;
  }

  const parsed = parseArguments(source.arguments);
  return {
    id: record.id,
    name,
    arguments: parsed.arguments,
    ...(typeof record.source_id === "string" && record.source_id.trim().length > 0
      ? { source_id: record.source_id.trim() }
      : {}),
    ...(parsed.invalid ? { invalid_arguments: true } : {})
  };
}

export type GatewayStreamEventName =
  | "context_notice"
  | "text-delta"
  | "tool-call"
  | "tool-result"
  | "approval-request"
  | "approval-result"
  | "done"
  | "error";

export interface GatewayPublicMessageRequest {
  content: ContentPart[];
  metadata?: Record<string, unknown>;
}

export interface GatewayConversationSummary {
  id: string;
  created_at: string;
  updated_at: string;
  title?: string;
  message_count?: number;
}

export interface GatewayConversationMessage {
  id: string;
  role: MessageRole;
  content: ContentPart[];
  created_at: string;
  metadata?: Record<string, unknown>;
  tool_call_id?: string;
  model?: string;
  provider?: string;
}

export interface GatewayConversationDetail {
  id: string;
  messages: GatewayConversationMessage[];
  title?: string;
  created_at: string;
  updated_at: string;
}

export interface GatewayStreamEvent<TData = Record<string, unknown>> {
  event: GatewayStreamEventName;
  data?: TData;
}

export interface GatewayListConversationsResponse {
  conversations: GatewayConversationSummary[];
  total: number;
  limit?: number;
  offset?: number;
}

export interface AgentLoopRequestMetadata {
  correlation_id: string;
  conversation_id?: string;
  trigger?: string;
  client_context?: Record<string, unknown>;
  actor_id?: string;
  actor_permissions?: string[] | string;
  allowed_tool_sources?: string[];
}

export interface AgentLoopRequest {
  messages: CanonicalMessage[];
  metadata?: AgentLoopRequestMetadata;
  model: string;
  provider: string;
  context_summary?: { source: "gateway"; method: "deterministic"; omitted_turn_count: number; text: string };
  auth_context: Record<string, unknown>;
}

export type AgentLoopChatRequest = AgentLoopRequest & {
  metadata: AgentLoopRequestMetadata;
};

export interface AgentLoopActorHeaders {
  "X-Actor-ID": string;
  "X-Actor-Permissions": string;
}

export type AgentLoopStreamEventName =
  | "text-delta"
  | "tool-call"
  | "tool-result"
  | "done"
  | "error";

export type AgentLoopStreamErrorCode =
  | "provider_error"
  | "model_unavailable"
  | "capability_unsupported"
  | "auth_error"
  | "tool_error"
  | "context_overflow"
  | "context_limit_unknown";

export interface AgentLoopStreamEvent<TData = Record<string, unknown>> {
  event: AgentLoopStreamEventName;
  data?: TData;
}

export interface CompletionRequest {
  messages: CanonicalMessage[];
  /** Data for the model that carries no message role or authority. */
  context_data?: ContentPart[];
  tools?: ToolDefinition[];
  stream?: boolean;
  model: string;
  provider: string;
  max_tokens?: number;
  temperature?: number;
}

export type ModelChatRequest = CompletionRequest & {
  tools: ToolDefinition[];
  stream: true;
};

export interface ModelStreamChunk {
  type: string;
  delta?: Record<string, unknown>;
}

export interface ModelAdapter {
  readonly name: string;
  readonly context_limits?: Record<string, Record<string, number>>;
  stream(request: ModelChatRequest): AsyncGenerator<ModelStreamChunk>;
}

export interface RuntimeConfiguration {
  memory_root: string;
  provider_adapter: string;
  auth_mode: string;
  tool_sources: string[];
}

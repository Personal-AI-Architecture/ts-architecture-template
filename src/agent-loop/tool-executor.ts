import {
  type AgentLoopRequestMetadata,
  type ToolCall,
  type ToolDefinition,
  normalizeToolCall,
  normalizeToolDefinition
} from "../types/contracts";
import { createApprovalGate, type ApprovalEvaluation, type ApprovalGate, type ToolApprovalEvent } from "../types/approval";
import { emitAuditLog } from "../types/audit";
import { toErrorDiagnostics } from "../types/safety";
import { stringifyMemoryJson } from "../types/json";

export interface ToolExecutionContext {
  metadata: AgentLoopRequestMetadata;
  signal?: AbortSignal;
  emit_approval?: (event: ToolApprovalEvent) => void;
  load_owner_skill?: (key: string, instructions: string) => void;
}

export type ToolHandler = (
  input: unknown,
  context: ToolExecutionContext
) => Promise<unknown> | unknown;

export interface ToolExecutionSuccess {
  ok: true;
  tool_call: ToolCall;
  output: unknown;
  content: string;
  approval_request?: ApprovalEvaluation["approval_request"];
  approval_result?: ApprovalEvaluation["approval_result"];
}

export interface ToolExecutionFailure {
  ok: false;
  tool_call: ToolCall;
  message: string;
  failure_code?: "tool_not_allowed" | "scope_violation" | "unauthorized" | "auth_unavailable" | "approval_denied" | "execution_failed";
  approval_request?: ApprovalEvaluation["approval_request"];
  approval_result?: ApprovalEvaluation["approval_result"];
}

export type ToolExecutionResult = ToolExecutionSuccess | ToolExecutionFailure;

export interface ToolExecutor {
  executeMany(toolCalls: ToolCall[], context: ToolExecutionContext): Promise<ToolExecutionResult[]>;
}

export interface ToolExecutorConfig {
  tools: ToolDefinition[];
  handlers?: Record<string, ToolHandler>;
  source_handlers?: ReadonlyMap<string, ReadonlyMap<string, ToolHandler>>;
  allowed_tool_sources?: string[];
  approval_gate?: ApprovalGate;
  request_approval?: (tool: ToolCall, context: ToolExecutionContext, mutatesState: boolean) => Promise<boolean | undefined>;
  authorize?: (tool: ToolCall) => Promise<boolean>;
}

interface RegisteredTool {
  name: string;
  source: string;
  mutates_state: boolean;
  required_permissions: string[];
}

function serializeToolOutput(value: unknown): string {
  if (typeof value === "string") {
    return value;
  }

  try {
    return stringifyMemoryJson(value);
  } catch {
    return String(value);
  }
}

function normalizeSource(value: unknown): string | undefined {
  if (typeof value !== "string") {
    return undefined;
  }
  const normalized = value.trim().toLowerCase();
  return normalized.length > 0 ? normalized : undefined;
}

function inferSourceFromToolName(name: string): string | undefined {
  const normalized = name.trim().toLowerCase();
  if (!normalized) {
    return undefined;
  }
  const match = /^([a-z0-9]+)[_:-]/.exec(normalized);
  if (match && match[1]) {
    return match[1];
  }
  return undefined;
}

function normalizePermissions(input: unknown): string[] {
  if (!Array.isArray(input)) {
    return [];
  }
  const values = new Set<string>();
  for (const value of input) {
    if (typeof value !== "string") {
      continue;
    }
    const normalized = value.trim();
    if (normalized.length > 0) {
      values.add(normalized);
    }
  }
  return [...values];
}

function inferMutatesState(tool: ToolDefinition): boolean {
  if (tool.mutates_state === true) {
    return true;
  }

  const prefix = tool.source ? `${tool.source}__` : undefined;
  const toolName = (prefix && tool.name.startsWith(prefix) ? tool.name.slice(prefix.length) : tool.name).toLowerCase();
  if (/(write|edit|delete|update|create|save|remove)/.test(toolName)) {
    return true;
  }

  return normalizePermissions(tool.required_permissions).some((permission) => /:(write|edit|delete)\b/.test(permission));
}

function buildRegistry(tools: ToolDefinition[]): Map<string, Map<string, RegisteredTool>> {
  const registry = new Map<string, Map<string, RegisteredTool>>();
  for (const tool of tools) {
    const normalized = normalizeToolDefinition(tool);
    const name = normalized?.name?.trim();
    if (!normalized || !name) {
      continue;
    }
    const source = normalized.source?.trim() || inferSourceFromToolName(name) || "internal";
    const candidates = registry.get(name) ?? new Map<string, RegisteredTool>();
    if (candidates.has(source)) throw new Error(`Tool "${name}" was configured more than once for source "${source}".`);
    candidates.set(source, {
      name,
      source,
      mutates_state: inferMutatesState(normalized),
      required_permissions: normalizePermissions(normalized.required_permissions)
    });
    registry.set(name, candidates);
  }
  return registry;
}

function normalizeSourceList(value: unknown): string[] {
  if (!Array.isArray(value)) {
    return [];
  }
  const values = new Set<string>();
  for (const entry of value) {
    const source = normalizeSource(entry);
    if (source) {
      values.add(source);
    }
  }
  return [...values];
}

function parseActorPermissions(value: unknown): Set<string> {
  const values = new Set<string>();

  if (Array.isArray(value)) {
    for (const entry of value) {
      if (typeof entry === "string" && entry.trim().length > 0) {
        values.add(entry.trim());
      }
    }
    return values;
  }

  if (typeof value !== "string") {
    return values;
  }

  for (const entry of value.split(",")) {
    const normalized = entry.trim();
    if (normalized.length > 0) {
      values.add(normalized);
    }
  }
  return values;
}

function hasPermission(actorPermissions: Set<string>, permission: string): boolean {
  if (actorPermissions.has("*") || actorPermissions.has(permission)) {
    return true;
  }

  const split = permission.split(":");
  if (split.length === 2) {
    const [resource] = split;
    if (actorPermissions.has(`${resource}:*`)) {
      return true;
    }
  }

  return false;
}

function canAccessTool(requiredPermissions: string[], actorPermissions: Set<string>): boolean {
  if (requiredPermissions.length === 0) {
    return true;
  }
  if (actorPermissions.size === 0) {
    return false;
  }
  return requiredPermissions.some((permission) => hasPermission(actorPermissions, permission));
}

function withinAllowedSources(source: string | undefined, allowedSources: string[] | undefined): boolean {
  if (allowedSources === undefined) {
    return true;
  }
  if (!source) {
    return false;
  }
  return allowedSources.includes(source);
}

function resolveAllowedSources(configuredSources: string[] | undefined, metadata: AgentLoopRequestMetadata): string[] | undefined {
  const metadataSources = Array.isArray(metadata.allowed_tool_sources)
    ? normalizeSourceList(metadata.allowed_tool_sources)
    : undefined;
  if (configuredSources === undefined) return metadataSources;
  if (metadataSources === undefined) return configuredSources;
  const metadataSet = new Set(metadataSources);
  return configuredSources.filter((source) => metadataSet.has(source));
}

function toToolFailure(
  toolCall: ToolCall,
  failureCode: ToolExecutionFailure["failure_code"] = "execution_failed",
  approval?: ApprovalEvaluation
): ToolExecutionFailure {
  return {
    ok: false,
    tool_call: toolCall,
    message: "Tool execution failed.",
    failure_code: failureCode,
    ...(approval ? approval : {})
  };
}

export function createToolExecutor(config: ToolExecutorConfig): ToolExecutor {
  const handlers = config.handlers ?? {};
  const toolRegistry = buildRegistry(config.tools);
  const configuredAllowedSources = config.allowed_tool_sources === undefined ? undefined : normalizeSourceList(config.allowed_tool_sources);
  const approvalGate = config.approval_gate ?? createApprovalGate();

  return {
    async executeMany(toolCalls: ToolCall[], context: ToolExecutionContext): Promise<ToolExecutionResult[]> {
      const actorPermissions = parseActorPermissions(context.metadata.actor_permissions);
      const allowedSources = resolveAllowedSources(configuredAllowedSources, context.metadata);

      const jobs = toolCalls.map(async (rawToolCall): Promise<ToolExecutionResult> => {
        context.signal?.throwIfAborted();
        const toolCall = normalizeToolCall(rawToolCall);
        if (!toolCall) {
          return toToolFailure(rawToolCall, "execution_failed");
        }

        const toolName = toolCall.name;
        const candidates = toolRegistry.get(toolName);
        const registeredTool = toolCall.source_id === undefined
          ? candidates?.size === 1 ? candidates.values().next().value : undefined
          : candidates?.get(toolCall.source_id);

        emitAuditLog({
          category: "tool",
          action: "tool_call",
          outcome: "success",
          target: toolName,
          correlation_id: context.metadata.correlation_id,
          actor_id: typeof context.metadata.actor_id === "string" ? context.metadata.actor_id : undefined,
          details: {
            stage: "received"
          }
        });

        if (!candidates || (toolCall.source_id !== undefined && !registeredTool)) {
          emitAuditLog({
            category: "tool",
            action: "tool_call",
            outcome: "deny",
            target: toolName,
            correlation_id: context.metadata.correlation_id,
            actor_id: typeof context.metadata.actor_id === "string" ? context.metadata.actor_id : undefined,
            details: {
              reason: "tool_not_allowed"
            }
          });
          return toToolFailure(toolCall, "tool_not_allowed");
        }

        const source = registeredTool?.source;
        if (!registeredTool || !withinAllowedSources(normalizeSource(source), allowedSources)) {
          emitAuditLog({
            category: "tool",
            action: "tool_scope_check",
            outcome: "deny",
            target: toolName,
            correlation_id: context.metadata.correlation_id,
            actor_id: typeof context.metadata.actor_id === "string" ? context.metadata.actor_id : undefined,
            details: {
              source,
              allowed_sources: allowedSources
            }
          });
          return toToolFailure(toolCall, "scope_violation");
        }

        toolCall.source_id = registeredTool.source;

        if (!config.authorize && !canAccessTool(registeredTool.required_permissions, actorPermissions)) {
          emitAuditLog({
            category: "tool",
            action: "tool_authorization_check",
            outcome: "deny",
            target: toolName,
            correlation_id: context.metadata.correlation_id,
            actor_id: typeof context.metadata.actor_id === "string" ? context.metadata.actor_id : undefined,
            details: {
              required_permissions: registeredTool?.required_permissions ?? []
            }
          });
          return toToolFailure(toolCall, "unauthorized");
        }
        if (config.authorize) {
          try {
            if (!await config.authorize(toolCall)) return toToolFailure(toolCall, "unauthorized");
          } catch (error) {
            context.signal?.throwIfAborted();
            emitAuditLog({ category: "tool", action: "tool_authorization_check", outcome: "failure",
              target: toolName, correlation_id: context.metadata.correlation_id, diagnostics: toErrorDiagnostics(error) });
            return toToolFailure(toolCall, "auth_unavailable");
          }
        }

        context.signal?.throwIfAborted();
        const handler = config.source_handlers?.get(registeredTool.source)?.get(toolName)
          ?? (candidates.size === 1 && Object.prototype.hasOwnProperty.call(handlers, toolName) ? handlers[toolName] : undefined);
        if (typeof handler !== "function") {
          return toToolFailure(toolCall, "tool_not_allowed");
        }
        if (toolCall.invalid_arguments) return toToolFailure(toolCall, "execution_failed");

        let approval: ApprovalEvaluation | undefined;
        const approvalDecision = await config.request_approval?.(toolCall, context, registeredTool?.mutates_state ?? false);
        if (approvalDecision === false) return toToolFailure(toolCall, "approval_denied");
        if (approvalDecision === true && config.authorize && !await config.authorize(toolCall)) {
          return toToolFailure(toolCall, "unauthorized");
        }
        if (registeredTool?.mutates_state && approvalDecision === undefined) {
          approval = await approvalGate.evaluate({
            action: "tool.execute.write",
            target: toolName,
            reason: `Tool ${toolName} performs a write operation.`,
            metadata: {
              tool_source: registeredTool.source ?? null,
              correlation_id: context.metadata.correlation_id
            }
          });

          emitAuditLog({
            category: "tool",
            action: "approval_request",
            outcome: "success",
            target: toolName,
            correlation_id: context.metadata.correlation_id,
            actor_id: typeof context.metadata.actor_id === "string" ? context.metadata.actor_id : undefined,
            details: {
              approval_id: approval.approval_request.approval_id,
              action: approval.approval_request.action,
              reason: approval.approval_request.reason
            }
          });

          emitAuditLog({
            category: "tool",
            action: "approval_result",
            outcome: approval.approval_result.approved ? "allow" : "deny",
            target: toolName,
            correlation_id: context.metadata.correlation_id,
            actor_id: typeof context.metadata.actor_id === "string" ? context.metadata.actor_id : undefined,
            details: {
              approval_id: approval.approval_result.approval_id,
              approved: approval.approval_result.approved,
              reason: approval.approval_result.reason
            }
          });

          if (!approval.approval_result.approved) {
            return toToolFailure(toolCall, "approval_denied", approval);
          }
        }

        try {
          context.signal?.throwIfAborted();
          const output = await handler(toolCall.arguments, context);
          context.signal?.throwIfAborted();
          emitAuditLog({
            category: "tool",
            action: "tool_call",
            outcome: "success",
            target: toolName,
            correlation_id: context.metadata.correlation_id,
            actor_id: typeof context.metadata.actor_id === "string" ? context.metadata.actor_id : undefined,
            details: {
              stage: "completed"
            }
          });
          return {
            ok: true,
            tool_call: toolCall,
            output,
            content: serializeToolOutput(output),
            ...(approval ? approval : {})
          };
        } catch (error) {
          emitAuditLog({
            category: "tool",
            action: "tool_call",
            outcome: "failure",
            target: toolName,
            correlation_id: context.metadata.correlation_id,
            actor_id: typeof context.metadata.actor_id === "string" ? context.metadata.actor_id : undefined,
            diagnostics: toErrorDiagnostics(error)
          });
          return toToolFailure(toolCall, "execution_failed", approval);
        }
      });

      return Promise.all(jobs);
    }
  };
}

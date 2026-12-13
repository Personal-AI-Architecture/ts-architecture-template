import { randomUUID } from "node:crypto";
import { linkSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type {
  ApprovalChoice, PendingToolApproval, TerminalToolApproval, ToolApprovalEvent
} from "../types/approval";
import { emitAuditLog } from "../types/audit";
import type { AuthContext } from "../types/contracts";

const choices = new Set<ApprovalChoice>(["approved", "denied", "cancelled"]);

export class ApprovalRequestError extends Error {
  constructor(readonly status_code: number, readonly error_code: string, message: string) {
    super(message);
  }
}

interface Pending {
  request: PendingToolApproval;
  resolve: (value: TerminalToolApproval) => void;
  reject: (reason: unknown) => void;
}

function parseDecision(value: unknown): { decision: ApprovalChoice; reason?: string } {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new ApprovalRequestError(400, "invalid_request", "An approval decision is required.");
  }
  const body = value as { decision?: ApprovalChoice; reason?: string };
  if (!body.decision || !choices.has(body.decision) ||
      Object.keys(body).some(key => !["decision", "reason"].includes(key)) ||
      (body.reason !== undefined && (typeof body.reason !== "string" || body.reason.length > 500))) {
    throw new ApprovalRequestError(400, "invalid_request", "The approval decision is invalid.");
  }
  return { decision: body.decision, reason: body.reason };
}

export function createToolApprovals(config: {
  state_root: string;
  authorize: (context: AuthContext) => Promise<boolean>;
  ttl_ms?: number;
}) {
  const pending = new Map<string, Pending>();
  const directory = join(config.state_root, "auth", "approval-decisions");
  const timeout = config.ttl_ms ?? 120_000;
  if (!Number.isSafeInteger(timeout) || timeout < 1 || timeout > 300_000) {
    throw new Error("Approval expiry must be between 1 and 300000 milliseconds.");
  }

  function readDecision(id: string): TerminalToolApproval | undefined {
    try {
      return JSON.parse(readFileSync(join(directory, `${id}.json`), "utf8")) as TerminalToolApproval;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
        throw new ApprovalRequestError(503, "approval_unavailable", "The approval decision could not be read.");
      }
    }
  }

  function settle(entry: Pending, decision: TerminalToolApproval["decision"],
    decidedBy?: string, reason?: string): TerminalToolApproval {
    const request = entry.request;
    const result: TerminalToolApproval = {
      request_id: request.request_id, actor_id: request.actor_id, decision,
      ...(decidedBy ? { decided_by: decidedBy } : {}),
      ...(reason ? { reason } : {}),
      decided_at: new Date().toISOString(), correlation_id: request.correlation_id
    };
    const file = join(directory, `${request.request_id}.json`);
    const temporary = `${file}-${randomUUID()}.tmp`;
    try {
      emitAuditLog({
        category: "approval", action: decision,
        outcome: decision === "approved" ? "allow" : "deny",
        actor_id: decidedBy ?? request.actor_id, correlation_id: request.correlation_id,
        target: request.request_id
      });
      mkdirSync(directory, { recursive: true, mode: 0o700 });
      writeFileSync(temporary, JSON.stringify(result), { flag: "wx", mode: 0o600, flush: true });
      // Link only after the full record is durable and never replace a terminal decision.
      linkSync(temporary, file);
    } catch (error) {
      const failure = new ApprovalRequestError(503, "approval_unavailable", "The approval decision could not be saved.");
      entry.reject(failure);
      throw failure;
    } finally {
      pending.delete(request.request_id);
      try { rmSync(temporary, { force: true }); } catch { /* Terminal file is authoritative. */ }
    }
    entry.resolve(result);
    return result;
  }

  return {
    async request(input: {
      tool_call_id: string;
      tool_name: string;
      context: AuthContext;
      signal?: AbortSignal;
      emit: (event: ToolApprovalEvent) => void;
    }): Promise<boolean> {
      input.signal?.throwIfAborted();
      const now = Date.now();
      const request: PendingToolApproval = {
        request_id: randomUUID(), tool_call_id: input.tool_call_id, actor_id: input.context.actor.id,
        tool_name: input.tool_name, summary: `Allow ${input.tool_name} to run?`, status: "pending",
        created_at: new Date(now).toISOString(), expires_at: new Date(now + timeout).toISOString(),
        correlation_id: input.context.correlation_id
      };
      emitAuditLog({
        category: "approval", action: "requested", outcome: "success", target: request.request_id,
        actor_id: request.actor_id, correlation_id: request.correlation_id
      });
      const decision = new Promise<TerminalToolApproval>((resolve, reject) => {
        pending.set(request.request_id, { request, resolve, reject });
      });
      function finishSystem(choice: "cancelled" | "expired"): void {
        const entry = pending.get(request.request_id);
        if (!entry) return;
        try { settle(entry, choice); } catch { /* The waiting operation receives the failure. */ }
      }
      const abort = () => finishSystem("cancelled");
      const timer = setTimeout(() => finishSystem("expired"), timeout);
      input.signal?.addEventListener("abort", abort, { once: true });
      try {
        input.emit({ event: "approval-request", data: request });
        const result = await decision;
        input.emit({ event: "approval-result", data: result });
        return result.decision === "approved";
      } finally {
        pending.delete(request.request_id);
        clearTimeout(timer);
        input.signal?.removeEventListener("abort", abort);
      }
    },

    async decide(id: string, value: unknown, context: AuthContext): Promise<TerminalToolApproval> {
      if (!await config.authorize(context)) {
        throw new ApprovalRequestError(403, "forbidden", "The actor cannot decide this approval request.");
      }
      if (!/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(id)) {
        throw new ApprovalRequestError(404, "not_found", "Approval request not found.");
      }
      const { decision, reason } = parseDecision(value);
      const previous = readDecision(id);
      if (previous) {
        if (previous.decision !== decision) {
          throw new ApprovalRequestError(409, "approval_resolved", "This approval request is already resolved.");
        }
        return previous;
      }
      const entry = pending.get(id);
      if (!entry) throw new ApprovalRequestError(404, "not_found", "Approval request not found.");
      if (Date.now() >= Date.parse(entry.request.expires_at)) {
        settle(entry, "expired");
        throw new ApprovalRequestError(409, "approval_expired", "This approval request has expired.");
      }
      return settle(entry, decision, context.actor.id, reason);
    }
  };
}

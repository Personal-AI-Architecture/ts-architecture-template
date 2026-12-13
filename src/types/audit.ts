import { AsyncLocalStorage } from "node:async_hooks";
import { randomUUID } from "node:crypto";

export type AuditOutcome = "allow" | "deny" | "success" | "failure" | "cancelled";

export interface StructuredAuditEntry {
  category: string;
  action: string;
  outcome: AuditOutcome;
  actor_id?: string;
  correlation_id?: string;
  target?: string;
  details?: Record<string, unknown>;
  diagnostics?: unknown;
}

const auditResults = {
  allow: "allowed",
  deny: "denied",
  success: "completed",
  failure: "failed",
  cancelled: "cancelled"
} as const;

export interface StructuredAuditRecord {
  id: string;
  occurred_at: string;
  event: string;
  actor_id: string;
  action: string;
  resource?: string;
  result: typeof auditResults[AuditOutcome];
  correlation_id: string;
  details?: Record<string, string>;
}

export interface AuditLogger {
  log(entry: StructuredAuditEntry): void;
}

interface AuditContext {
  actor_id: string;
  correlation_id: string;
  write(record: StructuredAuditRecord): void;
}

const context = new AsyncLocalStorage<AuditContext>();

export class AuditUnavailableError extends Error {
  constructor() {
    super("The audit record could not be saved.");
    this.name = "AuditUnavailableError";
  }
}

export function withAuditContext<TResult>(scope: AuditContext, work: () => TResult): TResult {
  return context.run(scope, work);
}

function auditResource(entry: StructuredAuditEntry): string | undefined {
  if (!entry.target || entry.category !== "network") return entry.target;
  try {
    const url = new URL(entry.target);
    return url.origin;
  } catch {
    return undefined;
  }
}

function auditDetails(entry: StructuredAuditEntry): Record<string, string> {
  const details: Record<string, string> = {};
  for (const key of ["approval_id", "operation", "stage"]) {
    const value = entry.details?.[key];
    if (typeof value === "string" && /^[a-z][a-z0-9_.:-]{0,127}$/i.test(value)) details[key] = value;
  }
  return details;
}

export function createAuditLogger(): AuditLogger {
  return {
    log(entry: StructuredAuditEntry): void {
      const scope = context.getStore();
      const resource = auditResource(entry);
      const details = auditDetails(entry);
      const record: StructuredAuditRecord = {
        id: randomUUID(),
        occurred_at: new Date().toISOString(),
        event: `${entry.category}.${entry.action}`,
        actor_id: entry.actor_id ?? scope?.actor_id ?? "system",
        action: entry.action,
        result: auditResults[entry.outcome],
        correlation_id: entry.correlation_id ?? scope?.correlation_id ?? randomUUID(),
        ...(resource ? { resource } : {}),
        ...(Object.keys(details).length ? { details } : {})
      };
      try {
        if (scope) scope.write(record);
        else process.stderr.write(`${JSON.stringify(record)}\n`);
      } catch {
        throw new AuditUnavailableError();
      }
    }
  };
}

const logger = createAuditLogger();

export function emitAuditLog(entry: StructuredAuditEntry): void {
  logger.log(entry);
}

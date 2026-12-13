import { parseMemoryJson, stringifyMemoryJson } from "../types/json";
declare const require: (id: string) => any;

const fs = require("fs").promises as {
  mkdir(path: string, options?: { recursive?: boolean; mode?: number }): Promise<void>;
  readFile(path: string, encoding?: string): Promise<string>;
  readdir(path: string): Promise<string[]>;
  realpath(path: string): Promise<string>;
  rename(from: string, to: string): Promise<void>;
  rm(path: string, options?: { force?: boolean }): Promise<void>;
  writeFile(path: string, data: string, encoding?: string): Promise<void>;
};
const path = require("path") as {
  join(...parts: string[]): string;
  dirname(file: string): string;
};

import { type CanonicalMessage } from "../types/contracts";
import { randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { MemoryConflictError, withMemoryLock } from "./lock";
import {
  createApprovalGate,
  type ApprovalDecider,
  type ApprovalEvaluation,
  type ApprovalMode
} from "../types/approval";
import { emitAuditLog } from "../types/audit";
import { toErrorDiagnostics } from "../types/safety";
import { exportMemoryData, type MemoryExportPayload } from "./export";
import { purgeUnappliedRecord, scrubHistory, scrubRecord } from "./portable-memory";
import {
  createPurgeFilter, pathFingerprint, portableRevision, PURGE_LEDGER_FILE, readLedgerDocument, readPurgeLedger
} from "./purge-ledger";
import {
  assertNoPendingMemoryOperation,
  commitMemoryHistoryRecord,
  finishMemoryChange,
  newMemoryHistoryRecord,
  readPendingChange,
  readPurgeGeneration,
  replaceMemoryFile,
  startMemoryChange,
  assertMemoryHistoryReady,
  finishMemoryPurge,
  initializeMemoryHistory,
  readMemoryHistory,
  readPendingPurge,
  startMemoryPurge,
  type MemoryChangeOperation,
  type MemoryHistoryHandle,
  type MemoryHistoryQuery,
  type MemoryHistoryRecord
} from "./history";

export interface MemoryToolsConfig {
  memory_root: string;
  approvals?: {
    mode?: ApprovalMode;
    decide?: ApprovalDecider;
  };
}

export interface MemoryRecord<TValue = unknown> {
  key: string;
  value: TValue;
  created_at: string;
  updated_at: string;
  revision?: string;
}

export interface ConversationRecord {
  conversation_id: string;
  messages: CanonicalMessage[];
  metadata: Record<string, unknown>;
}

export type MemoryEditPatch = Record<string, unknown>;

export interface MemoryListQuery {
  prefix?: string;
}

export interface MemorySearchQuery {
  query: string;
  limit?: number;
}

export class MemoryVersionNotFoundError extends Error {
  constructor() {
    super("No saved state for this Memory version.");
    this.name = "MemoryVersionNotFoundError";
  }
}

export interface MemoryTools {
  read<TValue = unknown>(key: string): Promise<MemoryRecord<TValue> | null>;
  write<TValue = unknown>(key: string, value: TValue, expectedRevision?: string | null,
    proposedRevision?: string): Promise<MemoryRecord<TValue>>;
  edit<TValue = unknown>(key: string, patch: MemoryEditPatch): Promise<MemoryRecord<TValue>>;
  delete(key: string, expectedRevision?: string | null): Promise<boolean>;
  purge(key: string): Promise<boolean>;
  restore<TValue = unknown>(key: string, version: string): Promise<MemoryRecord<TValue>>;
  search<TValue = unknown>(query: MemorySearchQuery): Promise<MemoryRecord<TValue>[]>;
  list<TValue = unknown>(query?: MemoryListQuery): Promise<MemoryRecord<TValue>[]>;
  history(query?: MemoryHistoryQuery): Promise<MemoryHistoryRecord[]>;
  export(): Promise<MemoryExportPayload>;
  saveConversation(
    conversationId: string,
    messages: CanonicalMessage[],
    metadata?: Record<string, unknown>,
    expectedRevision?: string,
    signal?: AbortSignal
  ): Promise<MemoryRecord<ConversationRecord>>;
  getConversation(conversationId: string): Promise<MemoryRecord<ConversationRecord> | null>;
  appendConversationMessage(
    conversationId: string,
    message: CanonicalMessage
  ): Promise<MemoryRecord<ConversationRecord>>;
}

const RECORDS_DIRECTORY = "records";
const CONVERSATION_PREFIX = "conversations/";
const activeMutations = new Set<string>();
interface PendingChange {
  next: MemoryRecord | null;
  history: MemoryHistoryRecord;
}

function parsePendingChange(value: unknown): PendingChange {
  const change = value as PendingChange;
  const record = change?.history;
  if (!record || typeof record.id !== "string" || typeof record.key !== "string" || !record.key.trim() ||
      typeof record.timestamp !== "string" || !["write", "edit", "delete", "restore"].includes(record.operation) ||
      (record.operation === "delete" ? change.next !== null : !isMemoryRecord(change.next) || change.next.key !== record.key)) {
    throw new Error("Invalid pending Memory change.");
  }
  return change;
}

function nowIso(): string {
  return new Date().toISOString();
}

function toConversationKey(conversationId: string): string {
  return `${CONVERSATION_PREFIX}${conversationId}`;
}

function assertNonEmptyKey(key: string): void {
  if (typeof key !== "string" || key.trim().length === 0) {
    throw new Error("Memory key must be a non-empty string.");
  }
}

function encodedFileName(key: string): string {
  return `${encodeURIComponent(key)}.json`;
}

function isObjectLike(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function mergePatch(currentValue: unknown, patch: MemoryEditPatch): unknown {
  if (isObjectLike(currentValue)) {
    return { ...currentValue, ...patch };
  }
  return { ...patch };
}

function isMemoryRecord(value: unknown): value is MemoryRecord<unknown> {
  if (!value || typeof value !== "object") {
    return false;
  }
  const candidate = value as MemoryRecord<unknown>;
  return (
    typeof candidate.key === "string" && Object.prototype.hasOwnProperty.call(candidate, "value") &&
    typeof candidate.created_at === "string" &&
    typeof candidate.updated_at === "string"
  );
}

async function createRecordsDirectory(memoryRoot: string): Promise<string> {
  const directory = path.join(memoryRoot, RECORDS_DIRECTORY);
  await fs.mkdir(directory, { recursive: true, mode: 0o700 });
  return directory;
}

async function readStoredRecord(recordsDir: string, key: string): Promise<MemoryRecord<unknown> | null> {
  const filePath = path.join(recordsDir, encodedFileName(key));
  try {
    const raw = await fs.readFile(filePath, "utf8");
    const parsed = parseMemoryJson(raw) as unknown;
    if (!isMemoryRecord(parsed) || parsed.key !== key) throw new Error(`Invalid Memory record: ${key}`);
    return parsed;
  } catch (error) {
    if ((error as { code?: string }).code === "ENOENT") return null;
    throw error;
  }
}

async function writeStoredRecord(recordsDir: string, record: MemoryRecord): Promise<void> {
  const filePath = path.join(recordsDir, encodedFileName(record.key));
  await replaceMemoryFile(filePath, `${stringifyMemoryJson(record, 2)}\n`);
}

async function deleteStoredRecord(recordsDir: string, key: string): Promise<void> {
  const filePath = path.join(recordsDir, encodedFileName(key));
  await fs.rm(filePath, { force: true });
}

async function readAllRecords(recordsDir: string): Promise<MemoryRecord<unknown>[]> {
  const files = (await fs.readdir(recordsDir)).filter((name) => name.endsWith(".json"));
  const records: MemoryRecord<unknown>[] = [];

  for (const fileName of files) {
    const fullPath = path.join(recordsDir, fileName);
    const raw = await fs.readFile(fullPath, "utf8");
    const parsed = parseMemoryJson(raw) as unknown;
    if (!isMemoryRecord(parsed) || encodedFileName(parsed.key) !== fileName) {
      throw new Error("Invalid Memory record filename or contents.");
    }
    records.push(parsed);
  }

  return records;
}

function copyRecordValue<T>(value: T): T {
  const serialized = stringifyMemoryJson(value);
  if (serialized === undefined) throw new Error("A Memory value must be JSON-serializable.");
  return parseMemoryJson(serialized) as T;
}

function serializeForSearch(value: unknown): string {
  if (typeof value === "string") {
    return value;
  }
  try {
    return stringifyMemoryJson(value) ?? "";
  } catch {
    return "";
  }
}

function buildMemoryApprovalGate(config: MemoryToolsConfig["approvals"] | undefined) {
  const customDecide = config?.decide;

  return createApprovalGate({
    mode: config?.mode,
    decide: async (request) => {
      const key = typeof request.metadata?.key === "string" ? request.metadata.key : "";
      if (key.startsWith(CONVERSATION_PREFIX) && ["memory.write", "memory.edit", "memory.delete"].includes(request.action)) {
        return {
          approved: true,
          reason: "Conversation persistence is auto-approved."
        };
      }

      if (typeof customDecide === "function") {
        return customDecide(request);
      }

      return false;
    }
  });
}

export async function createMemoryTools(config: MemoryToolsConfig): Promise<MemoryTools> {
  if (!config.memory_root || config.memory_root.trim().length === 0) {
    throw new Error("Memory root must be configured.");
  }

  await fs.mkdir(config.memory_root, { recursive: true, mode: 0o700 });
  const root = await fs.realpath(config.memory_root);
  const recordsDir = path.join(root, RECORDS_DIRECTORY);
  const historyHandle = await withMemoryLock(root, async () => {
    await createRecordsDirectory(root);
    const handle = await initializeMemoryHistory(root);
    const pendingChange = await readPendingChange(handle);
    const pendingPurge = await readPendingPurge(handle);
    if (pendingChange !== undefined && pendingPurge) throw new Error("Conflicting pending Memory operations.");
    if (pendingChange !== undefined) await completeChange(handle, parsePendingChange(pendingChange));
    if (pendingPurge) await completePurge(handle, pendingPurge);
    return handle;
  });
  const approvalGate = buildMemoryApprovalGate(config.approvals);

  async function requireWriteApproval(
    operation: MemoryChangeOperation | "purge",
    key: string
  ): Promise<ApprovalEvaluation> {
    const evaluation = await approvalGate.evaluate({
      action: `memory.${operation}`,
      target: key,
      reason: `Memory ${operation} operation requires approval.`,
      metadata: {
        key
      }
    });

    emitAuditLog({
      category: "memory",
      action: "approval_request",
      outcome: "success",
      target: key,
      details: {
        operation,
        approval_id: evaluation.approval_request.approval_id
      }
    });

    emitAuditLog({
      category: "memory",
      action: "approval_result",
      outcome: evaluation.approval_result.approved ? "allow" : "deny",
      target: key,
      details: {
        operation,
        approval_id: evaluation.approval_result.approval_id,
        reason: evaluation.approval_result.reason
      }
    });

    if (!evaluation.approval_result.approved) {
      throw new Error(`Memory ${operation} operation requires approval.`);
    }

    return evaluation;
  }

  async function read<TValue = unknown>(key: string): Promise<MemoryRecord<TValue> | null> {
    assertNonEmptyKey(key);
    return withStore(async () => await readStoredRecord(recordsDir, key) as MemoryRecord<TValue> | null);
  }

  async function withStore<T>(operation: () => Promise<T>): Promise<T> {
    return withMemoryLock(root, async () => {
      await assertNoPendingMemoryOperation(historyHandle);
      return operation();
    });
  }

  async function completeChange(handle: MemoryHistoryHandle, change: PendingChange): Promise<void> {
    if (change.next) await writeStoredRecord(recordsDir, change.next);
    else await deleteStoredRecord(recordsDir, change.history.key);
    await commitMemoryHistoryRecord(handle, change.history);
    await finishMemoryChange(handle);
  }

  async function completePurge(handle: MemoryHistoryHandle, key: string): Promise<boolean> {
    const records = await readAllRecords(recordsDir);
    const history = await readMemoryHistory(handle);
    const revisions = history.filter(event => event.key === key).map(event => portableRevision(event.id));
    for (const record of records) {
      if (record.key === key && record.revision) revisions.push(portableRevision(record.revision));
    }
    const conversationId = key.startsWith(CONVERSATION_PREFIX) ? key.slice(CONVERSATION_PREFIX.length) : undefined;
    const ledgers = readLedgerDocument(await readPurgeLedger(handle.directory), {
      purge_ledger: revisions,
      conversation_purge_ledger: conversationId && /^[a-zA-Z0-9._~-]{1,512}$/.test(conversationId) &&
        conversationId !== "." && conversationId !== ".." ? [conversationId] : [],
      purged_path_fingerprints: [pathFingerprint(key)]
    });
    await replaceMemoryFile(path.join(handle.directory, PURGE_LEDGER_FILE), stringifyMemoryJson(ledgers));
    const filter = createPurgeFilter(ledgers);
    await deleteStoredRecord(recordsDir, key);
    for (const record of records) {
      if (record.key === key) continue;
      const scrubbed = scrubRecord(record, filter);
      if (!isDeepStrictEqual(scrubbed, record)) await writeStoredRecord(recordsDir, scrubbed);
    }
    for (const file of await fs.readdir(recordsDir)) {
      if (/\.json\.[a-f0-9-]{36}\.tmp$/.test(file)) {
        await fs.rm(path.join(recordsDir, file), { force: true });
      }
    }
    const removedUnapplied = await purgeUnappliedRecord(root, key, ledgers);
    await finishMemoryPurge(handle, scrubHistory(history, filter, key));
    return removedUnapplied;
  }

  async function purge(key: string): Promise<boolean> {
    assertNonEmptyKey(key);
    await requireWriteApproval("purge", key);
    return withStore(async () => {
      const hadRecord = await readStoredRecord(recordsDir, key);
      const hadRevisions = (await readMemoryHistory(historyHandle, { key, limit: 1 })).length > 0;
      await startMemoryPurge(historyHandle, key);
      const removedUnapplied = await completePurge(historyHandle, key);
      emitAuditLog({ category: "memory", action: "purge", outcome: "success" });
      return !!hadRecord || hadRevisions || removedUnapplied;
    });
  }

  async function mutate<T>(key: string, operation: () => Promise<T>): Promise<T> {
    const recordPath = path.join(recordsDir, encodedFileName(key));
    if (activeMutations.has(recordPath)) {
      throw new MemoryConflictError("A concurrent Memory operation is changing this record.");
    }
    activeMutations.add(recordPath);
    try {
      return await operation();
    } finally {
      activeMutations.delete(recordPath);
    }
  }

  async function changeRecord<TValue>(
    key: string,
    operation: MemoryChangeOperation,
    resolveValue: (current: MemoryRecord | null) => Promise<TValue>,
    version?: string,
    signal?: AbortSignal,
    expectedRevision?: string | null,
    proposedRevision?: string
  ): Promise<MemoryRecord<TValue> | null> {
    assertNonEmptyKey(key);
    return mutate(key, async () => {
      try {
        const snapshot = await withStore(async () => ({
          record: await readStoredRecord(recordsDir, key),
          purgeGeneration: await readPurgeGeneration(historyHandle),
          lastChange: (await readMemoryHistory(historyHandle, { key, limit: 1 }))[0]?.id
        }));
        const current = snapshot.record;
        if (expectedRevision !== undefined && expectedRevision !== (current?.revision ?? current?.updated_at ?? null)) {
          throw new MemoryConflictError();
        }
        if (!current && operation === "delete") return null;
        if (!current && operation === "edit") throw new Error(`Cannot edit missing memory key: ${key}`);

        await requireWriteApproval(operation, key);
        return await withStore(async () => {
          if (snapshot.purgeGeneration !== await readPurgeGeneration(historyHandle) ||
              snapshot.lastChange !== (await readMemoryHistory(historyHandle, { key, limit: 1 }))[0]?.id ||
              !isDeepStrictEqual(current, await readStoredRecord(recordsDir, key))) {
            throw new MemoryConflictError();
          }
          await assertMemoryHistoryReady(historyHandle);
          const revision = proposedRevision ?? randomUUID();
          const changeId = `chg_${revision}`;
          if (proposedRevision && ((await readPurgeLedger(historyHandle.directory)).purge_ledger.includes(portableRevision(revision)) ||
              (await readMemoryHistory(historyHandle)).some((record) => portableRevision(record.id) === portableRevision(revision)))) {
            throw new MemoryConflictError("The proposed Memory revision is already committed.");
          }
          const timestamp = nowIso();
          const next = operation === "delete" ? null : {
            key,
            value: copyRecordValue(await resolveValue(current)),
            created_at: current?.created_at ?? timestamp,
            updated_at: timestamp,
            revision
          };
          const change = {
            next,
            history: newMemoryHistoryRecord({
              operation, key,
              previous_state: current ? current.value : null,
              next_state: next ? next.value : null,
              ...(version === undefined ? {} : { restored_from: version })
            })
          };
          change.history.id = changeId;
          await startMemoryChange(historyHandle, change, signal);
          await completeChange(historyHandle, change);
          emitAuditLog({ category: "memory", action: operation, outcome: "success", target: key });
          return next ?? (current as MemoryRecord<TValue>);
        });
      } catch (error) {
        emitAuditLog({
          category: "memory",
          action: operation,
          outcome: "failure",
          target: key,
          diagnostics: toErrorDiagnostics(error)
        });
        throw error;
      }
    });
  }

  async function saveRecord<TValue>(
    key: string,
    operation: "write" | "edit" | "restore",
    resolveValue: (current: MemoryRecord | null) => Promise<TValue>,
    version?: string,
    signal?: AbortSignal,
    expectedRevision?: string | null,
    proposedRevision?: string
  ): Promise<MemoryRecord<TValue>> {
    const saved = await changeRecord(key, operation, resolveValue, version, signal, expectedRevision, proposedRevision);
    if (!saved) throw new Error("Memory record could not be saved.");
    return saved;
  }

  async function write<TValue = unknown>(key: string, value: TValue, expectedRevision?: string | null,
    proposedRevision?: string): Promise<MemoryRecord<TValue>> {
    if (proposedRevision !== undefined && !/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(proposedRevision)) {
      throw new Error("A proposed Memory revision must be a UUIDv4.");
    }
    return saveRecord(key, "write", async () => value, undefined, undefined, expectedRevision, proposedRevision);
  }

  async function edit<TValue = unknown>(key: string, patch: MemoryEditPatch): Promise<MemoryRecord<TValue>> {
    return saveRecord(key, "edit", async (current) => mergePatch(current?.value, patch) as TValue);
  }

  async function remove(key: string, expectedRevision?: string | null): Promise<boolean> {
    return (await changeRecord(key, "delete", async () => null, undefined, undefined, expectedRevision)) !== null;
  }

  async function restore<TValue = unknown>(key: string, version: string): Promise<MemoryRecord<TValue>> {
    return saveRecord(key, "restore", async () => {
      const versions = await readMemoryHistory(historyHandle, { key });
      const previous = versions.find((record) => record.id === version);
      if (!previous || previous.operation === "delete" || !Object.prototype.hasOwnProperty.call(previous, "next_state")) {
        throw new MemoryVersionNotFoundError();
      }
      return previous.next_state as TValue;
    }, version);
  }

  async function list<TValue = unknown>(query: MemoryListQuery = {}): Promise<MemoryRecord<TValue>[]> {
    const all = await withStore(() => readAllRecords(recordsDir));
    const filtered = query.prefix
      ? all.filter((record) => record.key.startsWith(query.prefix ?? ""))
      : all;
    return filtered as MemoryRecord<TValue>[];
  }

  async function search<TValue = unknown>(query: MemorySearchQuery): Promise<MemoryRecord<TValue>[]> {
    const normalizedQuery = query.query.trim().toLowerCase();
    if (!normalizedQuery) {
      return [];
    }

    const all = await withStore(() => readAllRecords(recordsDir));
    const matching = all.filter((record) => {
      const keyText = record.key.toLowerCase();
      const valueText = serializeForSearch(record.value).toLowerCase();
      return keyText.includes(normalizedQuery) || valueText.includes(normalizedQuery);
    });

    const limit = typeof query.limit === "number" && query.limit > 0 ? query.limit : matching.length;
    return matching.slice(0, limit) as MemoryRecord<TValue>[];
  }

  async function history(query: MemoryHistoryQuery = {}): Promise<MemoryHistoryRecord[]> {
    return withStore(() => readMemoryHistory(historyHandle, query));
  }

  async function exportOperation(): Promise<MemoryExportPayload> {
    try {
      const payload = await exportMemoryData({ memory_root: root });
      emitAuditLog({
        category: "memory",
        action: "export",
        outcome: "success",
        details: {
          entry_count: payload.entries.length,
          conversation_count: payload.conversations.length
        }
      });
      return payload;
    } catch (error) {
      emitAuditLog({
        category: "memory",
        action: "export",
        outcome: "failure",
        diagnostics: toErrorDiagnostics(error)
      });
      throw error;
    }
  }

  async function saveConversation(
    conversationId: string,
    messages: CanonicalMessage[],
    metadata: Record<string, unknown> = {},
    expectedRevision?: string,
    signal?: AbortSignal
  ): Promise<MemoryRecord<ConversationRecord>> {
    const conversationValue: ConversationRecord = {
      conversation_id: conversationId,
      messages,
      metadata
    };
    return saveRecord(toConversationKey(conversationId), "write", async (current) => {
      if (expectedRevision !== undefined &&
          expectedRevision !== (current?.revision ?? current?.updated_at)) {
        throw new MemoryConflictError("The conversation changed while this turn was pending.");
      }
      return conversationValue;
    }, undefined, signal);
  }

  async function getConversation(
    conversationId: string
  ): Promise<MemoryRecord<ConversationRecord> | null> {
    return read<ConversationRecord>(toConversationKey(conversationId));
  }

  async function appendConversationMessage(
    conversationId: string,
    message: CanonicalMessage
  ): Promise<MemoryRecord<ConversationRecord>> {
    return saveRecord(toConversationKey(conversationId), "write", async (record) => {
      const existing = record as MemoryRecord<ConversationRecord> | null;
      return {
        conversation_id: conversationId,
        messages: [...(existing?.value.messages ?? []), message],
        metadata: existing?.value.metadata ?? {}
      };
    });
  }

  return {
    read,
    write,
    edit,
    delete: remove,
    purge,
    restore,
    search,
    list,
    history,
    export: exportOperation,
    saveConversation,
    getConversation,
    appendConversationMessage
  };
}

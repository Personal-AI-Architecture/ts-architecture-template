import { parseMemoryJson, stringifyMemoryJson } from "../types/json";
import { isDeepStrictEqual } from "node:util";
import { constants, promises as fs, renameSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { join } from "node:path";

export type MemoryChangeOperation = "write" | "edit" | "delete" | "restore";

export interface MemoryHistoryMetadata {
  schema_version: number;
  initialized_at: string;
}

export interface MemoryHistoryRecord {
  id: string;
  timestamp: string;
  operation: MemoryChangeOperation;
  key: string;
  previous_state: unknown;
  next_state: unknown;
  restored_from?: string;
}

export interface MemoryHistoryHandle {
  directory: string;
  metadata_path: string;
  log_path: string;
}

export interface MemoryHistoryQuery {
  key?: string;
  limit?: number;
}

const HISTORY_DIRECTORY = "history";
const HISTORY_METADATA_FILE = "meta.json";
const HISTORY_LOG_FILE = "changes.jsonl";
const PENDING_PURGE_FILE = "pending-purge.json";
const PURGE_GENERATION_FILE = "purge-generation";
const PENDING_CHANGE_FILE = "pending-change.json";
const HISTORY_SCHEMA_VERSION = 1;

function nowIso(): string {
  return new Date().toISOString();
}

function makeRecordId(): string {
  return `chg_${randomUUID()}`;
}

function parseHistory(raw: string): MemoryHistoryRecord[] {
  const ids = new Set<string>();
  return raw.split(/\r?\n/).filter((line) => line.trim()).map((line) => {
    const record = parseMemoryJson(line) as MemoryHistoryRecord;
    if (!record || typeof record.id !== "string" || typeof record.key !== "string" ||
        typeof record.timestamp !== "string" || !Number.isFinite(Date.parse(record.timestamp)) ||
        !record.id || ids.has(record.id) || !["write", "edit", "delete", "restore"].includes(record.operation) ||
        !Object.prototype.hasOwnProperty.call(record, "previous_state") ||
        !Object.prototype.hasOwnProperty.call(record, "next_state")) {
      throw new Error("Invalid Memory history record.");
    }
    ids.add(record.id);
    return record;
  });
}

async function verifyHistoryContents(metadataPath: string, logPath: string): Promise<void> {
  const metadata = parseMemoryJson(await fs.readFile(metadataPath, "utf8")) as MemoryHistoryMetadata;
  if (!metadata || metadata.schema_version !== HISTORY_SCHEMA_VERSION ||
      typeof metadata.initialized_at !== "string") {
    throw new Error("Invalid Memory history metadata.");
  }
  parseHistory(await fs.readFile(logPath, "utf8"));
}

async function ensureWritableFile(filePath: string): Promise<void> {
  try {
    const file = await fs.open(filePath, constants.O_WRONLY);
    await file.close();
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    throw new Error(`History file is not writable (${filePath}): ${reason}`);
  }
}

async function ensureExistingFile(filePath: string): Promise<void> {
  try {
    const stats = await fs.stat(filePath);
    if (!stats.isFile()) {
      throw new Error(`Expected file at ${filePath}`);
    }
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    throw new Error(`Required history file is unavailable (${filePath}): ${reason}`);
  }
}

async function historyFileExists(filePath: string): Promise<boolean> {
  try {
    if (!(await fs.stat(filePath)).isFile()) throw new Error(`Expected file at ${filePath}`);
    return true;
  } catch (error) {
    if ((error as { code?: string }).code === "ENOENT") return false;
    throw error;
  }
}

export async function initializeMemoryHistory(memoryRoot: string): Promise<MemoryHistoryHandle> {
  const directory = join(memoryRoot, HISTORY_DIRECTORY);
  const metadataPath = join(directory, HISTORY_METADATA_FILE);
  const logPath = join(directory, HISTORY_LOG_FILE);

  try {
    const [hasMetadata, hasLog] = await Promise.all([
      historyFileExists(metadataPath), historyFileExists(logPath)
    ]);
    if (hasMetadata !== hasLog) throw new Error("Memory history is incomplete.");
    if (!hasMetadata) {
      const metadata: MemoryHistoryMetadata = {
        schema_version: HISTORY_SCHEMA_VERSION,
        initialized_at: nowIso()
      };
      const staging = await fs.mkdtemp(join(memoryRoot, ".history-start-"));
      try {
        const options = { encoding: "utf8", flag: "wx", mode: 0o600 } as const;
        await fs.writeFile(join(staging, HISTORY_LOG_FILE), "", options);
        await fs.writeFile(join(staging, HISTORY_METADATA_FILE), `${stringifyMemoryJson(metadata, 2)}\n`, options);
        try { await fs.rmdir(directory); } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
        }
        await fs.rename(staging, directory);
      } finally {
        await fs.rm(staging, { recursive: true, force: true });
      }
    }
    await ensureWritableFile(logPath);
    await verifyHistoryContents(metadataPath, logPath);
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    throw new Error(`Unable to establish memory version history: ${reason}`);
  }

  return {
    directory,
    metadata_path: metadataPath,
    log_path: logPath
  };
}

export async function assertMemoryHistoryReady(handle: MemoryHistoryHandle): Promise<void> {
  await ensureExistingFile(handle.metadata_path);
  await ensureExistingFile(handle.log_path);
  await ensureWritableFile(handle.log_path);
}

export function newMemoryHistoryRecord(
  input: Omit<MemoryHistoryRecord, "id" | "timestamp">
): MemoryHistoryRecord {
  return { id: makeRecordId(), timestamp: nowIso(), ...input };
}

export async function commitMemoryHistoryRecord(
  handle: MemoryHistoryHandle, record: MemoryHistoryRecord
): Promise<void> {
  const records = await readMemoryHistory(handle);
  const committed = records.find((entry) => entry.id === record.id);
  if (committed) {
    if (!isDeepStrictEqual(committed, record)) throw new Error("Memory history revision has conflicting content.");
    return;
  }
  await replaceMemoryFile(handle.log_path, [...records, record].map((entry) => stringifyMemoryJson(entry)).join("\n") + "\n");
}

export async function readPurgeGeneration(handle: MemoryHistoryHandle): Promise<string | null> {
  return readOptionalFile(join(handle.directory, PURGE_GENERATION_FILE));
}

async function readOptionalFile(file: string): Promise<string | null> {
  try {
    return await fs.readFile(file, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
}

export async function readPendingChange(handle: MemoryHistoryHandle): Promise<unknown> {
  const raw = await readOptionalFile(join(handle.directory, PENDING_CHANGE_FILE));
  return raw === null ? undefined : parseMemoryJson(raw);
}

export async function startMemoryChange(handle: MemoryHistoryHandle, change: unknown, signal?: AbortSignal): Promise<void> {
  await verifyHistoryContents(handle.metadata_path, handle.log_path);
  await replaceMemoryFile(join(handle.directory, PENDING_CHANGE_FILE), stringifyMemoryJson(change), signal);
}

export async function finishMemoryChange(handle: MemoryHistoryHandle): Promise<void> {
  await fs.rm(join(handle.directory, PENDING_CHANGE_FILE));
}

export async function assertNoPendingMemoryOperation(handle: MemoryHistoryHandle): Promise<void> {
  if (await readPendingPurge(handle)) throw new Error("Memory is recovering a pending purge.");
  if (await readPendingChange(handle) !== undefined) {
    throw new Error("Memory has a pending change. Restart the runtime to complete recovery.");
  }
}

export async function readMemoryHistory(
  handle: MemoryHistoryHandle,
  query: MemoryHistoryQuery = {}
): Promise<MemoryHistoryRecord[]> {
  await assertMemoryHistoryReady(handle);
  const raw = await fs.readFile(handle.log_path, "utf8");
  const records = parseHistory(raw);

  const filtered = query.key ? records.filter((record) => record.key === query.key) : records;
  if (typeof query.limit === "number" && query.limit >= 0) {
    return query.limit === 0 ? [] : filtered.slice(-query.limit);
  }
  return filtered;
}

export async function readPendingPurge(handle: MemoryHistoryHandle): Promise<string | null> {
  let raw: string;
  try {
    raw = await fs.readFile(join(handle.directory, PENDING_PURGE_FILE), "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
  const record = parseMemoryJson(raw);
  if (typeof record?.key !== "string" || !record.key.trim()) {
    throw new Error("Invalid pending Memory purge.");
  }
  return record.key;
}

export async function replaceMemoryFile(file: string, contents: string, signal?: AbortSignal): Promise<void> {
  const temporary = `${file}.${randomUUID()}.tmp`;
  try {
    signal?.throwIfAborted();
    const handle = await fs.open(temporary, "wx", 0o600);
    try {
      await handle.writeFile(contents, "utf8");
      await handle.sync();
    } finally {
      await handle.close();
    }
    signal?.throwIfAborted();
    renameSync(temporary, file);
  } finally {
    await fs.rm(temporary, { force: true });
  }
}

export async function startMemoryPurge(handle: MemoryHistoryHandle, key: string): Promise<void> {
  await assertMemoryHistoryReady(handle);
  await verifyHistoryContents(handle.metadata_path, handle.log_path);
  await replaceMemoryFile(join(handle.directory, PENDING_PURGE_FILE), stringifyMemoryJson({ key }));
}

export async function finishMemoryPurge(handle: MemoryHistoryHandle, history: MemoryHistoryRecord[]): Promise<void> {
  const log = history.map(record => `${stringifyMemoryJson(record)}\n`).join("");
  await replaceMemoryFile(handle.log_path, log);
  for (const name of await fs.readdir(handle.directory)) {
    if ([HISTORY_LOG_FILE, PENDING_CHANGE_FILE, PENDING_PURGE_FILE, PURGE_GENERATION_FILE, "purge-ledger.json"].some(
        (file) => name.startsWith(`${file}.`)) && name.endsWith(".tmp")) {
      await fs.rm(join(handle.directory, name), { force: true });
    }
  }
  await replaceMemoryFile(join(handle.directory, PURGE_GENERATION_FILE), randomUUID());
  await fs.rm(join(handle.directory, PENDING_PURGE_FILE));
}

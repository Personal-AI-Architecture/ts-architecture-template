declare const require: (id: string) => any;

const fs = require("fs").promises as {
  mkdir(path: string, options?: { recursive?: boolean; mode?: number }): Promise<void>;
  readFile(path: string, encoding?: string): Promise<string>;
  readdir(path: string): Promise<string[]>;
};
const path = require("path") as {
  join(...parts: string[]): string;
};

import {
  type MemoryHistoryMetadata,
  type MemoryHistoryRecord,
  type MemoryHistoryHandle,
  initializeMemoryHistory,
  readMemoryHistory,
  assertNoPendingMemoryOperation
} from "./history";

interface StoredRecord {
  key: string;
  value: unknown;
  created_at: string;
  updated_at: string;
  revision?: string;
}

export interface MemoryExportOptions {
  memory_root: string;
}

export interface MemoryExportPayload {
  format: "paa-memory/1";
  exported_at: string;
  memory_root: string;
  entries: StoredRecord[];
  conversations: StoredRecord[];
  history: MemoryHistoryRecord[];
  history_metadata: MemoryHistoryMetadata;
  unapplied_import?: unknown;
}

import { withMemoryLock } from "./lock";

const RECORDS_DIRECTORY = "records";
const CONVERSATION_PREFIX = "conversations/";

function isStoredRecord(value: unknown): value is StoredRecord {
  if (!value || typeof value !== "object") {
    return false;
  }

  const candidate = value as StoredRecord;
  return (
    typeof candidate.key === "string" &&
    typeof candidate.created_at === "string" &&
    typeof candidate.updated_at === "string"
  );
}

async function ensureRecordsDirectory(memoryRoot: string): Promise<string> {
  const recordsPath = path.join(memoryRoot, RECORDS_DIRECTORY);
  await fs.mkdir(recordsPath, { recursive: true, mode: 0o700 });
  return recordsPath;
}

async function readRecordFile(filePath: string): Promise<StoredRecord | null> {
  const raw = await fs.readFile(filePath, "utf8");
  const parsed = JSON.parse(raw) as unknown;
  return isStoredRecord(parsed) ? parsed : null;
}

async function readHistoryMetadata(handle: MemoryHistoryHandle): Promise<MemoryHistoryMetadata> {
  const raw = await fs.readFile(handle.metadata_path, "utf8");
  const parsed = JSON.parse(raw) as MemoryHistoryMetadata;
  return parsed;
}

export async function exportMemoryData(options: MemoryExportOptions): Promise<MemoryExportPayload> {
  await fs.mkdir(options.memory_root, { recursive: true, mode: 0o700 });
  return withMemoryLock(options.memory_root, () => readExport(options));
}

async function readExport(options: MemoryExportOptions): Promise<MemoryExportPayload> {
  const historyHandle = await initializeMemoryHistory(options.memory_root);
  await assertNoPendingMemoryOperation(historyHandle);
  const recordsPath = await ensureRecordsDirectory(options.memory_root);
  const files = (await fs.readdir(recordsPath)).filter((name) => name.endsWith(".json"));
  const records: StoredRecord[] = [];

  for (const fileName of files) {
    const fullPath = path.join(recordsPath, fileName);
    const record = await readRecordFile(fullPath);
    if (record) {
      records.push(record);
    }
  }

  const [history, historyMetadata] = await Promise.all([
    readMemoryHistory(historyHandle),
    readHistoryMetadata(historyHandle)
  ]);

  const entries = records.filter((record) => !record.key.startsWith(CONVERSATION_PREFIX));
  const conversations = records.filter((record) => record.key.startsWith(CONVERSATION_PREFIX));
  let unappliedImport: unknown;
  try {
    unappliedImport = JSON.parse(await fs.readFile(path.join(options.memory_root, "unapplied-import.json"), "utf8"));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }

  return {
    format: "paa-memory/1",
    exported_at: new Date().toISOString(),
    memory_root: options.memory_root,
    entries,
    conversations,
    history,
    history_metadata: historyMetadata,
    ...(unappliedImport === undefined ? {} : { unapplied_import: unappliedImport })
  };
}

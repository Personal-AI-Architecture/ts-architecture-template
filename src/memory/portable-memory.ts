import { promises as fs } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { parseMemoryJson, stringifyMemoryJson } from "../types/json";
import { type StoredRecord } from "./export";
import { type MemoryHistoryRecord, type MemoryHistoryMetadata, replaceMemoryFile } from "./history";
import { withMemoryLock } from "./lock";
import { type ImportGap, readForeignFacets } from "./archive";
import { document, toPortableConversation, validDate } from "./portable-conversations";
import {
  createPurgeFilter, hasLedgerDocument, PURGE_LEDGER_FILE, readLedgerDocument, type PurgeLedger
} from "./purge-ledger";

const CONVERSATIONS = "conversations/";
const CHANGE_OPERATIONS = new Set(["write", "edit", "delete", "restore"]);
const KNOWN_FIELDS = new Set(["format", "exported_at", "memory_root", "entries", "conversations", "history", "history_metadata",
  "conversation_records", "record_versions", "preferences", "tool_visibility", "purge_ledger",
  "purged_revisions", "conversation_purge_ledger", "purged_path_fingerprints", "unapplied_import"]);

interface UnappliedImport {
  gaps?: ImportGap[];
  records?: StoredRecord[];
  history?: MemoryHistoryRecord[];
  fields?: {
    unapplied_import?: UnappliedImport;
    python_activity?: { entries?: PythonActivity[]; history?: PythonActivity[] };
    python_unconverted?: { id?: string }[];
    portable_conversation_records?: { id: string; row: unknown }[];
  };
}

interface PythonActivity {
  kind?: string;
  id?: string;
  conversation_id?: string;
}

function scrubUnapplied(bundle: UnappliedImport, filter: ReturnType<typeof createPurgeFilter>, exactPath?: string): void {
  if (!bundle || typeof bundle !== "object") return;
  const reject = (key: string, revision?: string) => key === exactPath ||
    (key.startsWith(CONVERSATIONS) && filter.containsConversation(key.slice(CONVERSATIONS.length))) ||
    (revision === undefined && filter.containsPath(key)) || filter.containsRevision(revision);
  if (Array.isArray(bundle.gaps)) {
    bundle.gaps = bundle.gaps.filter(item => typeof item?.path !== "string" || !reject(item.path));
  }
  if (Array.isArray(bundle.records)) {
    bundle.records = bundle.records.filter(record => typeof record?.key !== "string" || !reject(record.key, record.revision))
      .map(record => scrubRecord(record, filter));
  }
  if (Array.isArray(bundle.history)) bundle.history = scrubHistory(bundle.history, filter, exactPath);
  if (bundle.fields?.unapplied_import) scrubUnapplied(bundle.fields.unapplied_import, filter, exactPath);
  if (!bundle.fields) return;
  const matchesConversation = (id?: string) => typeof id === "string" && reject(CONVERSATIONS + id);
  const keep = (item: PythonActivity) => !matchesConversation(item?.conversation_id) &&
    !(item?.kind === "conversation" && matchesConversation(item.id));
  const activity = bundle.fields.python_activity;
  if (Array.isArray(activity?.entries)) activity.entries = activity.entries.filter(keep);
  if (Array.isArray(activity?.history)) activity.history = activity.history.filter(keep);
  if (Array.isArray(bundle.fields.python_unconverted)) {
    bundle.fields.python_unconverted = bundle.fields.python_unconverted.filter(record => !matchesConversation(record?.id));
  }
  if (Array.isArray(bundle.fields.portable_conversation_records)) {
    bundle.fields.portable_conversation_records = bundle.fields.portable_conversation_records
      .filter(record => !matchesConversation(record?.id))
      .map(record => ({ id: record.id, row: filter.scrubConversation(record.row) }));
  }
}

export async function purgeUnappliedRecord(root: string, key: string, ledger: PurgeLedger): Promise<boolean> {
  const name = "unapplied-import.json";
  const filename = join(root, name);
  let removed = false;
  try {
    const bundle: UnappliedImport = parseMemoryJson(await fs.readFile(filename, "utf8"));
    const before = stringifyMemoryJson(bundle);
    scrubUnapplied(bundle, createPurgeFilter(ledger), key);
    removed = before !== stringifyMemoryJson(bundle);
    if (removed) await replaceMemoryFile(filename, stringifyMemoryJson(bundle, 2));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
  for (const file of await fs.readdir(root)) {
    if (file.startsWith(`${name}.`) && file.endsWith(".tmp")) {
      await fs.rm(join(root, file), { force: true });
    }
  }
  return removed;
}

function validRecord(record: StoredRecord): boolean {
  return !!record && typeof record.key === "string" && !!record.key.trim() &&
    Object.prototype.hasOwnProperty.call(record, "value") && validDate(record.created_at) && validDate(record.updated_at) &&
    (record.revision === undefined || typeof record.revision === "string");
}

function validChange(record: MemoryHistoryRecord): boolean {
  return !!record && typeof record.key === "string" && !!record.key.trim() && typeof record.id === "string" &&
    !!record.id && validDate(record.timestamp) && CHANGE_OPERATIONS.has(record.operation);
}

export function scrubRecord(record: StoredRecord, filter: ReturnType<typeof createPurgeFilter>): StoredRecord {
  return record.key.startsWith(CONVERSATIONS) ? { ...record, value: filter.scrubConversation(record.value) } : record;
}

export function scrubHistory(history: MemoryHistoryRecord[], filter: ReturnType<typeof createPurgeFilter>,
  exactPath?: string): MemoryHistoryRecord[] {
  const purgedPaths = new Set<string>();
  const lastState = new Map<string, unknown>();
  return history.flatMap(event => {
    if (event.key === exactPath || filter.containsRevision(event.id) || filter.containsRevision(event.restored_from) ||
        (event.key.startsWith(CONVERSATIONS) && filter.containsConversation(event.key.slice(CONVERSATIONS.length)))) {
      purgedPaths.add(event.key);
      return [];
    }
    const previous = purgedPaths.has(event.key) ? lastState.get(event.key) ?? null : event.previous_state;
    lastState.set(event.key, event.next_state);
    return [{ ...event,
      previous_state: event.key.startsWith(CONVERSATIONS) ? filter.scrubConversation(previous) : previous,
      next_state: event.key.startsWith(CONVERSATIONS) ? filter.scrubConversation(event.next_state) : event.next_state }];
  });
}

export async function importMemoryData(archive: unknown, destination: string, latestPurgeLedger?: unknown): Promise<ImportGap[]> {
  const source = document(archive);
  if (!source || (source.format !== undefined && source.format !== "paa-memory/1")) {
    throw new Error("Unrecognized Memory export.");
  }
  if (latestPurgeLedger !== undefined && !hasLedgerDocument(latestPurgeLedger)) {
    throw new Error("The current Memory purge ledger is missing.");
  }
  const ledger = latestPurgeLedger === undefined ? readLedgerDocument(source) : readLedgerDocument(source, latestPurgeLedger);
  const incomingUnapplied = document(source.unapplied_import) as UnappliedImport | undefined;
  const gaps: ImportGap[] = Array.isArray(incomingUnapplied?.gaps)
    ? incomingUnapplied.gaps.filter(gap => typeof gap?.path === "string" && typeof gap?.reason === "string")
    : [];
  const incomingFields = Object.fromEntries(Object.entries(source)
    .filter(([key, value]) => !KNOWN_FIELDS.has(key) && value != null));
  const extraFields = { ...document(incomingUnapplied?.fields), ...incomingFields };
  for (const field of Object.keys(incomingFields)) {
    gaps.push({ path: field, reason: "Preserved for the owner without applying it to the destination." });
  }
  let records: StoredRecord[];
  let history: MemoryHistoryRecord[];
  let historyMetadata: MemoryHistoryMetadata;
  const native = source.history_metadata !== undefined || !("conversation_records" in source);
  if (native) {
    const { entries, conversations, history: incoming, history_metadata: metadata } = source;
    const parsedMetadata = document(metadata);
    if (!Array.isArray(entries) || !Array.isArray(conversations) || !Array.isArray(incoming) ||
        parsedMetadata?.schema_version !== 1 || !validDate(parsedMetadata.initialized_at)) {
      throw new Error("Unrecognized Memory export.");
    }
    records = [...entries, ...conversations];
    if (!records.every(validRecord) || new Set(records.map(({ key }) => key)).size !== records.length ||
        entries.some(({ key }) => key.startsWith(CONVERSATIONS)) ||
        conversations.some(({ key }) => !key.startsWith(CONVERSATIONS))) {
      throw new Error("Invalid or duplicate records in the Memory export.");
    }
    if (!incoming.every(validChange) || new Set(incoming.map(({ id }) => id)).size !== incoming.length) {
      throw new Error("Invalid or duplicate versions in the Memory export.");
    }
    for (const record of conversations) {
      if (!toPortableConversation(record)) gaps.push({ path: record.key, reason: "Unsupported conversation content or properties." });
    }
    history = incoming;
    historyMetadata = parsedMetadata as unknown as MemoryHistoryMetadata;
  } else if ("conversation_records" in source) {
    const converted = readForeignFacets(source, ledger);
    records = converted.records;
    history = converted.history;
    gaps.push(...converted.gaps);
    if (converted.opaqueConversations.length) {
      const retained = Array.isArray(extraFields.portable_conversation_records) ? extraFields.portable_conversation_records : [];
      extraFields.portable_conversation_records = [...retained, ...converted.opaqueConversations];
    }
    historyMetadata = { schema_version: 1, initialized_at: new Date().toISOString() };
  } else {
    throw new Error("Unrecognized Memory export.");
  }

  const filter = createPurgeFilter(ledger);
  const unsupported = new Set(gaps.map(({ path }) => path));
  const scrubbedHistory = scrubHistory(history, filter);
  const suppressed = new Set(history.filter(event => filter.containsRevision(event.id) || filter.containsRevision(event.restored_from))
    .map(event => event.key));
  const lastChange = new Map(history.map(event => [event.key, event]));
  records = records.filter(({ key, revision }) => {
    if (filter.containsRevision(revision) || (key.startsWith(CONVERSATIONS) &&
        filter.containsConversation(key.slice(CONVERSATIONS.length)))) return false;
    const latest = lastChange.get(key);
    return !filter.containsPath(key) || (latest !== undefined && !filter.containsRevision(latest.id)) ||
      (revision !== undefined && !suppressed.has(key));
  }).map(record => scrubRecord(record, filter));
  const preservedRecords = Array.isArray(incomingUnapplied?.records) ? incomingUnapplied.records.filter(validRecord) : [];
  const preservedHistory = Array.isArray(incomingUnapplied?.history) ? incomingUnapplied.history.filter(validChange) : [];
  const bundle: UnappliedImport = {
    gaps: [...new Map(gaps.map(gap => [gap.path, gap])).values()], fields: extraFields,
    records: [...new Map([...preservedRecords, ...records.filter(({ key }) => unsupported.has(key))]
      .map(record => [record.key, record])).values()],
    history: [...new Map([...preservedHistory, ...scrubbedHistory.filter(({ key }) => unsupported.has(key))]
      .map(event => [event.id, event])).values()]
  };
  scrubUnapplied(bundle, filter);

  const target = resolve(destination);
  const parent = dirname(target);
  await fs.mkdir(parent, { recursive: true, mode: 0o700 });
  async function assertNewTarget(): Promise<void> {
    try {
      await fs.lstat(target);
      throw new Error("Import destination must be a new Memory directory.");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
  }
  await assertNewTarget();
  const stage = await fs.mkdtemp(join(parent, ".paa-import-"));
  try {
    const recordsDirectory = join(stage, "records");
    const historyDirectory = join(stage, "history");
    await fs.mkdir(recordsDirectory, { mode: 0o700 });
    await fs.mkdir(historyDirectory, { mode: 0o700 });
    const options = { encoding: "utf8", flag: "wx", mode: 0o600 } as const;
    for (const record of records) {
      if (!unsupported.has(record.key)) {
        await fs.writeFile(join(recordsDirectory, `${encodeURIComponent(record.key)}.json`),
          stringifyMemoryJson(record, 2) + "\n", options);
      }
    }
    await fs.writeFile(join(historyDirectory, "meta.json"), stringifyMemoryJson(historyMetadata), options);
    await fs.writeFile(join(historyDirectory, PURGE_LEDGER_FILE), stringifyMemoryJson(ledger), options);
    await fs.writeFile(join(historyDirectory, "changes.jsonl"),
      scrubbedHistory.filter(({ key }) => !unsupported.has(key)).map(event => stringifyMemoryJson(event) + "\n").join(""), options);
    if (bundle.gaps?.length || Object.keys(extraFields).length) {
      await fs.writeFile(join(stage, "unapplied-import.json"), stringifyMemoryJson(bundle, 2), options);
    }
    await withMemoryLock(parent, async () => {
      await assertNewTarget();
      await fs.rename(stage, target);
    }, ".memory-import.lock");
  } finally {
    await fs.rm(stage, { recursive: true, force: true });
  }
  return bundle.gaps ?? [];
}

import { promises as fs } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { type MemoryExportPayload } from "./export";
import { replaceMemoryFile } from "./history";

interface ImportGap {
  path: string;
  reason: string;
}

type PortableRecord = MemoryExportPayload["entries"][number];
const contentTypes = new Set(["text", "image", "file", "tool_call", "tool_result"]);
const roles = new Set(["system", "user", "assistant", "tool"]);
const changeOperations = new Set(["write", "edit", "delete", "restore"]);

interface UnappliedImport {
  gaps?: ImportGap[];
  records?: PortableRecord[];
  history?: MemoryExportPayload["history"];
  fields?: {
    unapplied_import?: UnappliedImport;
    python_activity?: { entries?: PythonActivity[]; history?: PythonActivity[] };
    python_unconverted?: { id?: string }[];
  };
}

interface PythonActivity {
  kind?: string;
  id?: string;
  conversation_id?: string;
}

function stripUnappliedRecord(bundle: UnappliedImport, key: string): void {
  if (!bundle || typeof bundle !== "object") return;
  if (Array.isArray(bundle.gaps)) bundle.gaps = bundle.gaps.filter(item => item?.path !== key);
  if (Array.isArray(bundle.records)) bundle.records = bundle.records.filter(record => record?.key !== key);
  if (Array.isArray(bundle.history)) bundle.history = bundle.history.filter(record => record?.key !== key);
  if (bundle.fields?.unapplied_import) stripUnappliedRecord(bundle.fields.unapplied_import, key);
  if (key.startsWith("conversations/") && bundle.fields) {
    const id = key.slice("conversations/".length);
    const keep = (item: PythonActivity) => item?.conversation_id !== id && !(item?.kind === "conversation" && item.id === id);
    const activity = bundle.fields.python_activity;
    if (Array.isArray(activity?.entries)) activity.entries = activity.entries.filter(keep);
    if (Array.isArray(activity?.history)) activity.history = activity.history.filter(keep);
    if (Array.isArray(bundle.fields.python_unconverted)) {
      bundle.fields.python_unconverted = bundle.fields.python_unconverted.filter(record => record?.id !== id);
    }
  }
}

export async function purgeUnappliedRecord(root: string, key: string): Promise<boolean> {
  const name = "unapplied-import.json";
  const filename = join(root, name);
  let removed = false;
  try {
    const bundle: UnappliedImport = JSON.parse(await fs.readFile(filename, "utf8"));
    const before = JSON.stringify(bundle);
    stripUnappliedRecord(bundle, key);
    removed = before !== JSON.stringify(bundle);
    if (removed) await replaceMemoryFile(filename, JSON.stringify(bundle, null, 2));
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

function validDate(value: unknown): boolean {
  return typeof value === "string" && Number.isFinite(Date.parse(value));
}

function validRecord(record: PortableRecord): boolean {
  return !!record && typeof record.key === "string" && !!record.key.trim() &&
    Object.prototype.hasOwnProperty.call(record, "value") &&
    validDate(record.created_at) && validDate(record.updated_at);
}

function conversationGap(record: PortableRecord): string | undefined {
  const value = record.value as {
    conversation_id?: string;
    messages?: { role: string; content: string | { type: string }[] }[];
  };
  if (!value || value.conversation_id !== record.key.slice("conversations/".length) || !Array.isArray(value.messages)) {
    return "Invalid conversation identity or message list.";
  }
  for (const message of value.messages) {
    if (!message || !roles.has(message.role)) return "Unsupported message role.";
    if (typeof message.content === "string") continue;
    if (!Array.isArray(message.content) || message.content.some(part => !part || !contentTypes.has(part.type))) {
      return "Unsupported conversation content type.";
    }
  }
  return undefined;
}

export async function importMemoryData(archive: unknown, destination: string): Promise<ImportGap[]> {
  const bundle = archive as MemoryExportPayload;
  if (!bundle || (bundle.format !== undefined && bundle.format !== "paa-memory/1") ||
      !Array.isArray(bundle.entries) || !Array.isArray(bundle.conversations) ||
      !Array.isArray(bundle.history) || bundle.history_metadata?.schema_version !== 1 ||
      !validDate(bundle.history_metadata.initialized_at)) {
    throw new Error("Unrecognized Memory export.");
  }
  const records = [...bundle.entries, ...bundle.conversations];
  if (!records.every(validRecord) || new Set(records.map(({ key }) => key)).size !== records.length ||
      bundle.entries.some(({ key }) => key.startsWith("conversations/")) ||
      bundle.conversations.some(({ key }) => !key.startsWith("conversations/"))) {
    throw new Error("Invalid or duplicate records in the Memory export.");
  }
  if (!bundle.history.every(record => record && typeof record.key === "string" && !!record.key.trim() &&
      typeof record.id === "string" && !!record.id && validDate(record.timestamp) && changeOperations.has(record.operation)) ||
      new Set(bundle.history.map(({ id }) => id)).size !== bundle.history.length) {
    throw new Error("Invalid or duplicate versions in the Memory export.");
  }

  const gaps: ImportGap[] = [];
  for (const record of bundle.conversations) {
    const reason = conversationGap(record);
    if (reason) gaps.push({ path: record.key, reason });
  }
  const unsupported = new Set(gaps.map(({ path }) => path));
  const extraFields = Object.fromEntries(Object.entries(bundle).filter(([key]) =>
    !["format", "exported_at", "memory_root", "entries", "conversations", "history", "history_metadata"].includes(key)));
  for (const field of Object.keys(extraFields)) {
    gaps.push({ path: field, reason: "Preserved for the owner without applying it to the destination." });
  }

  const target = resolve(destination);
  const parent = dirname(target);
  await fs.mkdir(parent, { recursive: true, mode: 0o700 });
  try {
    await fs.lstat(target);
    throw new Error("Import destination must be a new Memory directory.");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
  const stage = await fs.mkdtemp(join(parent, ".paa-import-"));
  try {
    const recordsDirectory = join(stage, "records");
    const historyDirectory = join(stage, "history");
    await fs.mkdir(recordsDirectory, { mode: 0o700 });
    await fs.mkdir(historyDirectory, { mode: 0o700 });
    for (const record of records) {
      if (!unsupported.has(record.key)) {
        await fs.writeFile(join(recordsDirectory, `${encodeURIComponent(record.key)}.json`),
          JSON.stringify(record, null, 2) + "\n", { encoding: "utf8", flag: "wx", mode: 0o600 });
      }
    }
    await fs.writeFile(join(historyDirectory, "meta.json"), JSON.stringify(bundle.history_metadata),
      { encoding: "utf8", mode: 0o600 });
    await fs.writeFile(join(historyDirectory, "changes.jsonl"),
      bundle.history.filter(({ key }) => !unsupported.has(key)).map(event => JSON.stringify(event) + "\n").join(""),
      { encoding: "utf8", mode: 0o600 });
    if (gaps.length) {
      await fs.writeFile(join(stage, "unapplied-import.json"), JSON.stringify({
        gaps, fields: extraFields,
        records: records.filter(({ key }) => unsupported.has(key)),
        history: bundle.history.filter(({ key }) => unsupported.has(key))
      }, null, 2), { encoding: "utf8", mode: 0o600 });
    }
    await fs.rename(stage, target);
  } finally {
    await fs.rm(stage, { recursive: true, force: true });
  }
  return gaps;
}

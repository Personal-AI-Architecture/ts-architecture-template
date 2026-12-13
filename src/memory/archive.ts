import { isDeepStrictEqual } from "node:util";
import { type MemoryExportPayload, type StoredRecord } from "./export";
import { type MemoryHistoryRecord } from "./history";
import {
  document, fromPortableConversation, portableConversationRows, toPortableConversation, validDate, validIdentifier
} from "./portable-conversations";
import { createPurgeFilter, portableRevision, type PurgeLedger } from "./purge-ledger";

export interface ImportGap {
  path: string;
  reason: string;
}

interface Version {
  path: string;
  revision: string;
  modified_at: string;
  deleted: boolean;
  value: unknown;
  restored_from?: string;
}

interface ToolIdentity {
  source_id: string;
  name: string;
}

export interface PortableFacets extends PurgeLedger {
  conversation_records: ReturnType<typeof toPortableConversation>[];
  record_versions: Record<string, Version[]>;
  preferences?: unknown;
  tool_visibility?: ToolIdentity[];
}

const CONVERSATIONS = "conversations/";
const EPOCH = "1970-01-01T00:00:00.000Z";
const VERSION_PATTERN = /^[0-9a-f]{32}$/;

export function projectPortableFacets(entries: StoredRecord[], conversations: StoredRecord[],
  history: MemoryHistoryRecord[], ledger: PurgeLedger): PortableFacets {
  const versions = new Map<string, Version[]>();
  for (const event of history) {
    if (event.key.startsWith(CONVERSATIONS)) continue;
    const previous = versions.get(event.key) ?? [];
    const restoredFrom = event.restored_from && portableRevision(event.restored_from);
    previous.push({
      path: event.key, revision: portableRevision(event.id), modified_at: event.timestamp,
      deleted: event.operation === "delete", value: event.operation === "delete" ? null : event.next_state ?? null,
      ...(restoredFrom && previous.some(item => item.revision === restoredFrom) ? { restored_from: restoredFrom } : {})
    });
    versions.set(event.key, previous);
  }
  for (const entry of entries) {
    const previous = versions.get(entry.key) ?? [];
    const latest = previous[previous.length - 1];
    if (!latest || latest.deleted || !isDeepStrictEqual(latest.value, entry.value)) {
      previous.push({ path: entry.key, revision: portableRevision(entry.revision ?? `${entry.key}\0${entry.updated_at}`),
        modified_at: entry.updated_at, deleted: false, value: entry.value });
    }
    versions.set(entry.key, previous);
  }
  const preferences = entries.find(entry => entry.key === "preferences")?.value;
  const configuredTools = entries.find(entry => entry.key === "tool-visibility")?.value;
  return {
    ...ledger,
    conversation_records: conversations.map(toPortableConversation).filter(
      (conversation): conversation is NonNullable<typeof conversation> => conversation !== undefined),
    record_versions: Object.fromEntries(versions),
    ...(preferences === undefined ? {} : { preferences }),
    ...(Array.isArray(configuredTools) ? { tool_visibility: configuredTools } : {})
  };
}

export function readForeignFacets(source: Record<string, unknown>, ledger: PurgeLedger) {
  const versions = source.record_versions === undefined ? {} : document(source.record_versions);
  if (!versions) throw new Error("Invalid Memory record versions.");
  const gaps: ImportGap[] = [];
  const records: StoredRecord[] = [];
  const history: MemoryHistoryRecord[] = [];
  const opaqueConversations: { id: string; row: unknown }[] = [];
  const filter = createPurgeFilter(ledger);
  const purged = new Set(ledger.purge_ledger);
  const seen = new Set<string>();
  for (const [key, changes] of Object.entries(versions)) {
    if (!key || key.startsWith(CONVERSATIONS) || !Array.isArray(changes) || !changes.length) {
      throw new Error("Invalid Memory record version path.");
    }
    const validRestores = new Set<string>();
    let current: StoredRecord | undefined;
    for (const raw of changes) {
      const change = document(raw);
      if (!change || change.path !== key || typeof change.revision !== "string" ||
          !VERSION_PATTERN.test(change.revision) || seen.has(change.revision) || !validDate(change.modified_at) ||
          typeof change.deleted !== "boolean" || (!change.deleted && !Object.prototype.hasOwnProperty.call(change, "value")) ||
          (change.restored_from != null && (typeof change.restored_from !== "string" || !validRestores.has(change.restored_from)))) {
        throw new Error("Invalid or duplicate Memory record version.");
      }
      const { revision, modified_at: timestamp, deleted, restored_from: restoredFrom, value } = change;
      seen.add(revision);
      if (!deleted) validRestores.add(revision);
      if (filter.containsRevision(revision) || purged.has(revision) ||
          (typeof restoredFrom === "string" && purged.has(restoredFrom))) {
        purged.add(revision);
        continue;
      }
      history.push({ id: revision, key, timestamp,
        operation: deleted ? "delete" : typeof restoredFrom === "string" ? "restore" : "write",
        previous_state: current?.value ?? null, next_state: deleted ? null : value,
        ...(typeof restoredFrom === "string" ? { restored_from: restoredFrom } : {})
      });
      current = deleted ? undefined : { key, value, revision, created_at: current?.created_at ?? timestamp, updated_at: timestamp };
    }
    if (current) records.push(current);
  }
  ledger.purge_ledger = [...purged].sort();

  const ids = new Set<string>();
  for (const { id, row } of portableConversationRows(source.conversation_records)) {
    if (!validIdentifier(id) || ids.has(id)) throw new Error("Invalid or duplicate conversation identifier.");
    ids.add(id);
    if (filter.containsConversation(id)) continue;
    const clean = filter.scrubConversation(row);
    const record = fromPortableConversation(id, clean);
    if (record) records.push(record);
    else {
      gaps.push({ path: CONVERSATIONS + id, reason: "Unsupported conversation content or properties." });
      opaqueConversations.push({ id, row: clean });
    }
  }

  const timestamp = validDate(source.exported_at) ? source.exported_at : EPOCH;
  function applySetting(key: string, value: unknown): void {
    const existing = records.find(record => record.key === key);
    if (existing && isDeepStrictEqual(existing.value, value)) return;
    if (existing) records.splice(records.indexOf(existing), 1);
    records.push({ key, value, created_at: timestamp, updated_at: timestamp });
  }
  if (source.preferences != null && !filter.containsPath("preferences")) {
    const preference = document(source.preferences);
    if (!preference || typeof preference.model !== "string" || !preference.model ||
        typeof preference.active_provider_profile !== "string" || !preference.active_provider_profile) {
      throw new Error("Invalid portable model preferences.");
    }
    applySetting("preferences", preference);
  }
  if (source.tool_visibility != null && !filter.containsPath("tool-visibility")) {
    const visibility = source.tool_visibility;
    if (!Array.isArray(visibility) || !visibility.every(tool =>
      typeof document(tool)?.source_id === "string" && !!tool.source_id &&
      typeof tool.name === "string" && !!tool.name)) throw new Error("Invalid portable tool visibility.");
    applySetting("tool-visibility", visibility);
  }
  return { records, history, gaps, opaqueConversations };
}

export type NativeArchive = Omit<MemoryExportPayload, keyof PortableFacets>;

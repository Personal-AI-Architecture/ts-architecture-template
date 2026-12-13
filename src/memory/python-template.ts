import { randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { type CanonicalMessage, type ContentPart } from "../types/contracts";
import { type MemoryExportPayload } from "./export";

type PortableRecord = MemoryExportPayload["conversations"][number];

interface ConversationValue {
  conversation_id: string;
  messages: CanonicalMessage[];
  metadata: Record<string, unknown>;
}

interface PythonMessage {
  role: CanonicalMessage["role"];
  content: ContentPart[];
  tool_calls: { id: string; name: string; arguments: Record<string, unknown>; source_id?: string }[];
  tool_call_id: string | null;
}

interface MessageDetails {
  id: string;
  created_at: string;
  model?: string;
  provider?: string;
}

interface PythonConversation {
  id: string;
  created_at: string;
  updated_at: string;
  title?: string | null;
  messages: PythonMessage[];
  message_details: MessageDetails[];
}

interface ModelPreferences {
  model: string;
  active_provider_profile: string;
}

const PREFIX = "conversations/";
const contentTypes = new Set(["text", "image", "file", "tool_call", "tool_result"]);
const roles = new Set(["system", "user", "assistant", "tool"]);

function preferences(value: unknown): ModelPreferences | null {
  const saved = value as ModelPreferences;
  return typeof saved?.model === "string" && !!saved.model &&
    typeof saved.active_provider_profile === "string" && !!saved.active_provider_profile ? saved : null;
}

function projection(record: PortableRecord): PythonConversation | undefined {
  const value = record.value as ConversationValue;
  if (!value || !Array.isArray(value.messages) || !value.metadata ||
      record.key !== PREFIX + value.conversation_id) return undefined;
  const index = Array.isArray(value.metadata.message_index) ? value.metadata.message_index : [];
  const messages: PythonMessage[] = [];
  for (const message of value.messages) {
    if (!message || !roles.has(message.role)) return undefined;
    const content: ContentPart[] = typeof message.content === "string"
      ? [{ type: "text", text: message.content }] : message.content;
    if (!Array.isArray(content) || content.some(part => !part || !contentTypes.has(part.type))) return undefined;
    messages.push({
      role: message.role, content,
      tool_calls: message.role === "assistant" ? message.tool_calls?.map(call => ({
        id: call.id, name: call.name, arguments: call.arguments, source_id: call.source_id ?? "internal"
      })) ?? [] : [],
      tool_call_id: message.role === "tool" ? message.tool_call_id : null
    });
  }
  return {
    id: value.conversation_id, created_at: record.created_at, updated_at: record.updated_at,
    title: typeof value.metadata.title === "string" ? value.metadata.title : null,
    messages,
    message_details: messages.map((_message, offset) => {
      const detail = index[offset];
      return { id: detail?.message_id ?? `${value.conversation_id}-msg-${offset + 1}`,
        created_at: detail?.created_at ?? record.created_at,
        ...(detail?.model ? { model: detail.model } : {}), ...(detail?.provider ? { provider: detail.provider } : {}) };
    })
  };
}

function fromPython(value: unknown, original?: PortableRecord): PortableRecord | null {
  const saved = value as PythonConversation;
  if (!saved || typeof saved.id !== "string" || !saved.id.trim() || !Number.isFinite(Date.parse(saved.created_at)) ||
      !Number.isFinite(Date.parse(saved.updated_at)) || !Array.isArray(saved.messages) ||
      !Array.isArray(saved.message_details) || saved.messages.length !== saved.message_details.length) return null;
  const projected = original ? projection(original) : undefined;
  if (original && isDeepStrictEqual(projected, { ...saved, title: saved.title ?? null })) return original;
  const previousValue = original?.value as ConversationValue | undefined;
  const previousIndex = Array.isArray(previousValue?.metadata.message_index) ? previousValue.metadata.message_index : [];
  const previousById = new Map(projected?.message_details.map((detail, offset) => [detail.id, offset]));
  const messages: CanonicalMessage[] = [];
  const index = [];
  for (const [offset, message] of saved.messages.entries()) {
    const detail = saved.message_details[offset];
    if (!message || !roles.has(message.role) || !Array.isArray(message.content) ||
        message.content.some(part => !part || !contentTypes.has(part.type)) ||
        !detail || typeof detail.id !== "string" || !Number.isFinite(Date.parse(detail.created_at))) return null;
    const { role, content } = message;
    if (role === "assistant") {
      if (!Array.isArray(message.tool_calls) || message.tool_calls.some(call =>
        !call || typeof call.id !== "string" || typeof call.name !== "string" || !call.arguments ||
        typeof call.arguments !== "object" || Array.isArray(call.arguments))) return null;
      messages.push({ role, content, ...(message.tool_calls.length ? { tool_calls: message.tool_calls } : {}) });
    } else if (role === "tool") {
      if (!message.tool_call_id) return null;
      messages.push({ role, content, tool_call_id: message.tool_call_id });
    } else {
      messages.push({ role, content });
    }
    const previousOffset = previousById.get(detail.id);
    const retained = previousOffset !== undefined && isDeepStrictEqual(projected?.messages[previousOffset], message)
      ? previousIndex[previousOffset] : undefined;
    index.push({ message_id: detail.id, role, content, created_at: detail.created_at,
      ...(retained?.metadata ? { metadata: retained.metadata } : {}),
      ...(retained?.turn ? { turn: retained.turn } : {}),
      ...(typeof detail.model === "string" ? { model: detail.model } : {}),
      ...(typeof detail.provider === "string" ? { provider: detail.provider } : {}) });
  }
  return { key: PREFIX + saved.id, created_at: saved.created_at, updated_at: saved.updated_at,
    revision: randomUUID(), value: {
      conversation_id: saved.id, messages,
      metadata: { ...previousValue?.metadata,
        ...(typeof saved.title === "string" ? { title: saved.title } : {}), message_index: index }
    } };
}

export function toPythonTemplate(source: MemoryExportPayload) {
  if (source?.format !== "paa-memory/1" || !Array.isArray(source.conversations) || !Array.isArray(source.entries)) {
    throw new Error("Expected a TypeScript Memory export using paa-memory/1.");
  }
  const conversations: PythonConversation[] = [];
  const unconverted: string[] = [];
  for (const record of source.conversations) {
    const converted = projection(record);
    if (converted) conversations.push(converted);
    else unconverted.push(record.key);
  }
  return { conversations, preferences: preferences(source.entries.find(record => record.key === "preferences")?.value),
    unconverted };
}

export function fromPythonTemplate(source: unknown, original?: MemoryExportPayload): MemoryExportPayload {
  const archive = source as { conversation_records?: unknown[]; preferences?: unknown; history?: unknown; entries?: unknown };
  if (!archive || !Array.isArray(archive.conversation_records)) throw new Error("Expected a Python template Memory export.");
  if (original && original.format !== "paa-memory/1") throw new Error("Expected a paa-memory/1 continuity archive.");
  const byKey = new Map((original?.conversations ?? []).map(record => [record.key, record]));
  const history = [...original?.history ?? []];
  const unconverted = [];
  const seen = new Set<string>();
  for (const value of archive.conversation_records) {
    const id = (value as PythonConversation | null)?.id;
    const prior = typeof id === "string" ? byKey.get(PREFIX + id) : undefined;
    const record = fromPython(value, prior);
    if (!record || seen.has(record.key)) {
      unconverted.push(value);
      continue;
    }
    seen.add(record.key);
    if (record === prior) continue;
    history.push({ id: randomUUID(), operation: "write", key: record.key, timestamp: record.updated_at,
      previous_state: prior?.value ?? null, next_state: record.value });
    byKey.set(record.key, record);
  }

  const entries = [...original?.entries ?? []];
  const selected = preferences(archive.preferences);
  const saved = entries.find(record => record.key === "preferences");
  const importedPreferences = selected ? { ...preferences(saved?.value), ...selected } : null;
  const now = new Date().toISOString();
  if (importedPreferences && !isDeepStrictEqual(saved?.value, importedPreferences)) {
    const existing = entries.indexOf(saved as PortableRecord);
    const next = { key: "preferences", value: importedPreferences, created_at: saved?.created_at ?? now,
      updated_at: now, revision: randomUUID() };
    if (existing >= 0) entries[existing] = next;
    else entries.push(next);
    history.push({ id: randomUUID(), operation: "write", key: next.key, timestamp: now,
      previous_state: saved?.value ?? null, next_state: importedPreferences });
  }
  return { ...original, format: "paa-memory/1", exported_at: now, memory_root: "",
    entries, conversations: [...byKey.values()], history,
    history_metadata: original?.history_metadata ?? { schema_version: 1, initialized_at: now },
    unapplied_import: { fields: {
      ...(original?.unapplied_import ? { unapplied_import: original.unapplied_import } : {}),
      python_activity: { entries: archive.entries, history: archive.history },
      python_metadata: Object.fromEntries(Object.entries(archive).filter(([name]) =>
        !["memory_root", "conversation_records", "preferences", "entries", "history", "conversations"].includes(name))),
      ...(unconverted.length ? { python_unconverted: unconverted } : {}),
      ...(archive.preferences != null && !selected ? { python_preferences: archive.preferences } : {})
    } }
  };
}

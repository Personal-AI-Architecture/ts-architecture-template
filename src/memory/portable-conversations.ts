import { type MemoryExportPayload } from "./export";
import { isExactJsonNumber } from "../types/json";

type StoredRecord = MemoryExportPayload["conversations"][number];
type Document = Record<string, unknown>;
type Part = Document & { type: string };
type Message = Document & { role: string; content: Part[] };
interface Detail extends Document {
  id: string;
  created_at: string;
}
interface PortableConversation {
  id: string;
  created_at: string;
  updated_at: string;
  title?: string;
  messages: Message[];
  message_details: Detail[];
}

const CONVERSATION_PREFIX = "conversations/";
const allowedParts: Record<string, readonly string[]> = {
  system: ["text", "image", "file"],
  user: ["text", "image", "file"],
  assistant: ["text", "image", "file", "tool_call"],
  tool: ["tool_result"]
};

export function document(value: unknown): Document | undefined {
  return value !== null && typeof value === "object" && !isExactJsonNumber(value) && !Array.isArray(value) ? value as Document : undefined;
}

export function validDate(value: unknown): value is string {
  return typeof value === "string" && /(?:Z|[+-]\d\d:\d\d)$/i.test(value) && Number.isFinite(Date.parse(value));
}

export function validIdentifier(value: unknown): value is string {
  return typeof value === "string" && /^[a-zA-Z0-9._~-]{1,512}$/.test(value) && value !== "." && value !== "..";
}

function validPart(value: unknown, role: string): value is Part {
  const part = document(value);
  if (!part || typeof part.type !== "string" || !allowedParts[role]?.includes(part.type) ||
      (part.extensions !== undefined && !document(part.extensions))) return false;
  switch (part.type) {
    case "text": return typeof part.text === "string";
    case "image":
    case "file":
      return typeof part.url === "string" && /^[a-z][a-z0-9+.-]*:/i.test(part.url) &&
        (part.name === undefined || typeof part.name === "string") &&
        (part.mime_type === undefined || typeof part.mime_type === "string");
    case "tool_call":
      return typeof part.id === "string" && !!part.id && typeof part.source_id === "string" && !!part.source_id &&
        typeof part.name === "string" && !!part.name && !!document(part.arguments);
    case "tool_result":
      return typeof part.tool_call_id === "string" && !!part.tool_call_id && Object.prototype.hasOwnProperty.call(part, "result") &&
        (part.is_error === undefined || typeof part.is_error === "boolean");
    default: return false;
  }
}

function canonicalMessage(value: unknown): Message | undefined {
  const message = document(value);
  if (!message || typeof message.role !== "string" || !Object.prototype.hasOwnProperty.call(allowedParts, message.role) ||
      (message.extensions !== undefined && !document(message.extensions))) return undefined;
  const { role } = message;
  let content = typeof message.content === "string" ? [{ type: "text", text: message.content }] : message.content;
  if (role === "tool" && typeof message.tool_call_id === "string" &&
      (!Array.isArray(content) || !content.some(part => part?.type === "tool_result"))) {
    content = [{ type: "tool_result", tool_call_id: message.tool_call_id, result: message.content }];
  }
  if (!Array.isArray(content) || !content.every(part => validPart(part, role))) return undefined;
  const parts: Part[] = content.slice();
  if (role === "assistant" && Array.isArray(message.tool_calls)) {
    const existing = new Set(parts.filter(part => part.type === "tool_call").map(part => part.id));
    for (const call of message.tool_calls) {
      if (!document(call)) return undefined;
      const part = { ...call, type: "tool_call", source_id: call.source_id ?? "internal" };
      if (!validPart(part, role)) return undefined;
      if (!existing.has(part.id)) parts.push(part);
      existing.add(part.id);
    }
  }
  return { role, content: parts, ...(message.extensions === undefined ? {} : { extensions: message.extensions }) };
}

function canonicalDetail(value: unknown): Detail | undefined {
  const detail = document(value);
  if (!detail || !validIdentifier(detail.id) || !validDate(detail.created_at) ||
      (detail.metadata != null && !document(detail.metadata)) ||
      (detail.extensions != null && !document(detail.extensions))) return undefined;
  for (const field of ["provider", "model"]) {
    if (detail[field] != null && (typeof detail[field] !== "string" || !detail[field])) return undefined;
  }
  return detail as Detail;
}

export function toPortableConversation(record: StoredRecord): PortableConversation | undefined {
  const value = document(record.value);
  const id = record.key.slice(CONVERSATION_PREFIX.length);
  if (!value || value.conversation_id !== id || !validIdentifier(id) || !Array.isArray(value.messages)) return undefined;
  const metadata = document(value.metadata);
  const index = Array.isArray(metadata?.message_index) ? metadata.message_index : [];
  const messages: Message[] = [];
  const details: Detail[] = [];
  for (const [offset, row] of value.messages.entries()) {
    const message = canonicalMessage(row);
    if (!message) return undefined;
    const detail = document(index[offset]);
    const extensions = { ...document(detail?.extensions) };
    if (detail?.turn !== undefined && document(detail.turn)?.status !== "completed") extensions["paa.turn"] = detail.turn;
    const idAndTime = {
      id: typeof detail?.message_id === "string" ? detail.message_id : `${id}-msg-${offset + 1}`,
      created_at: typeof detail?.created_at === "string" ? detail.created_at : record.created_at
    };
    const projected = canonicalDetail({
      ...idAndTime,
      ...(detail?.metadata === undefined ? {} : { metadata: detail.metadata }),
      ...(typeof detail?.model === "string" ? { model: detail.model } : {}),
      ...(typeof detail?.provider === "string" ? { provider: detail.provider } : {}),
      ...(Object.keys(extensions).length ? { extensions } : {})
    });
    if (!projected) return undefined;
    messages.push(message);
    details.push(projected);
  }
  return { id, created_at: record.created_at, updated_at: record.updated_at,
    ...(typeof metadata?.title === "string" ? { title: metadata.title } : {}), messages, message_details: details };
}

export function portableConversationRows(source: unknown): { id: string; row: unknown }[] {
  if (source === null) return [];
  if (Array.isArray(source)) return source.map(row => ({ id: document(row)?.id as string, row }));
  const map = document(source);
  if (!map) throw new Error("Invalid saved conversation records.");
  return Object.entries(map).map(([id, row]) => ({ id, row }));
}

export function fromPortableConversation(id: string, row: unknown): StoredRecord | undefined {
  const source = document(row);
  if (!source || source.id !== id || !validIdentifier(id) || !validDate(source.created_at) ||
      !validDate(source.updated_at) || !Array.isArray(source.messages)) return undefined;
  const details = source.message_details ?? source.messages;
  if (!Array.isArray(details) || source.messages.length !== details.length) return undefined;
  const messages: Document[] = [];
  const index: Document[] = [];
  const messageIds = new Set<string>();
  for (const [offset, original] of source.messages.entries()) {
    const detail = canonicalDetail(details[offset]);
    const message = canonicalMessage(document(original)?.message ?? original);
    if (!message || !detail || messageIds.has(detail.id)) return undefined;
    messageIds.add(detail.id);
    const detailExtensions = { ...document(detail.extensions) };
    const turn = detail.turn ?? detailExtensions["paa.turn"];
    delete detailExtensions["paa.turn"];
    if (document(turn)?.status === "completed") detailExtensions["paa.turn"] = turn;
    const extensions = { ...detailExtensions, ...document(message.extensions) };
    messages.push({ ...message, ...(Object.keys(extensions).length ? { extensions } : {}),
      ...(message.role === "tool" ? { tool_call_id: message.content[0]?.tool_call_id } : {}) });
    index.push({
      message_id: detail.id, role: message.role, content: message.content, created_at: detail.created_at,
      ...(detail.metadata == null ? {} : { metadata: detail.metadata }),
      ...(detail.model == null ? {} : { model: detail.model }),
      ...(detail.provider == null ? {} : { provider: detail.provider }),
      ...(turn === undefined ? {} : { turn }),
      ...(Object.keys(detailExtensions).length ? { extensions: detailExtensions } : {})
    });
  }
  return { key: CONVERSATION_PREFIX + id, created_at: source.created_at, updated_at: source.updated_at,
    value: { conversation_id: id, messages,
      metadata: { ...(typeof source.title === "string" ? { title: source.title } : {}), message_index: index } } };
}

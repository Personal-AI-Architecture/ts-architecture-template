import { createHash } from "node:crypto";
import { promises as fs } from "node:fs";
import { join } from "node:path";
import { parseMemoryJson, stringifyMemoryJson } from "../types/json";
import { document, validIdentifier } from "./portable-conversations";

type Document = Record<string, unknown>;
export const PURGE_LEDGER_FILE = "purge-ledger.json";
const CONVERSATIONS = "conversations/";
const ledgerFields = ["purge_ledger", "purged_revisions", "conversation_purge_ledger", "purged_path_fingerprints"];
const portableRevisionPattern = /^[0-9a-f]{32}$/;
const uuidPattern = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
const OMIT = Symbol("purged Memory reference");

export function pathFingerprint(path: string): string {
  return createHash("sha256").update("purged-memory-path\0" + path).digest("hex").slice(0, 32);
}

export function portableRevision(id: string): string {
  const normalized = id.replace(/^chg_/, "").toLowerCase();
  if (portableRevisionPattern.test(normalized)) return normalized;
  if (uuidPattern.test(normalized)) return normalized.replace(/-/g, "");
  return createHash("sha256").update(id).digest("hex").slice(0, 32);
}

export interface PurgeLedger {
  purge_ledger: string[];
  conversation_purge_ledger: string[];
  purged_path_fingerprints: string[];
}

export function readLedgerDocument(...archives: unknown[]): PurgeLedger {
  const result = { purge_ledger: [] as string[], conversation_purge_ledger: [] as string[], purged_path_fingerprints: [] as string[] };
  for (const archive of archives) {
    const data = document(archive);
    if (!data) throw new Error("Invalid Memory purge ledger.");
    for (const field of ledgerFields) {
      if (!(field in data)) continue;
      const entries = data[field];
      const validate = field === "conversation_purge_ledger" ? validIdentifier :
        (value: unknown) => typeof value === "string" && portableRevisionPattern.test(value);
      if (!Array.isArray(entries) || !entries.every(validate)) throw new Error("Invalid Memory purge ledger.");
      const destination = field === "purged_revisions" ? "purge_ledger" : field as keyof PurgeLedger;
      result[destination] = [...new Set(result[destination].concat(entries))].sort();
    }
  }
  return result;
}

export function hasLedgerDocument(value: unknown): boolean {
  const archive = document(value);
  return !!archive && ledgerFields.some(field => field in archive);
}

export async function readPurgeLedger(historyDirectory: string): Promise<PurgeLedger> {
  try {
    return readLedgerDocument(parseMemoryJson(await fs.readFile(join(historyDirectory, PURGE_LEDGER_FILE), "utf8")));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    return readLedgerDocument();
  }
}

export function createPurgeFilter(ledger: PurgeLedger) {
  const paths = new Set(ledger.purged_path_fingerprints);
  const conversations = new Set(ledger.conversation_purge_ledger);
  const revisions = new Set(ledger.purge_ledger);
  function containsPath(path: unknown): boolean {
    if (typeof path !== "string") return false;
    if (path.startsWith(CONVERSATIONS) && conversations.has(path.slice(CONVERSATIONS.length))) return true;
    return paths.has(pathFingerprint(path));
  }
  function containsRevision(revision: unknown): boolean {
    return typeof revision === "string" && revisions.has(portableRevision(revision));
  }
  function containsConversation(id: unknown): boolean {
    return typeof id === "string" && conversations.has(id);
  }
  function selectedRecord(item: Document): boolean {
    if (containsConversation(item.conversation_id)) return true;
    const referencePath = item.key ?? item.path;
    if (typeof referencePath !== "string") return false;
    const revision = item.revision ?? (item.operation && item.id);
    return containsRevision(revision) || (revision === undefined && containsPath(referencePath));
  }

  // Each model-facing Memory read returns identified records or version rows.
  // Scrub those managed copies together with versions of the conversations.
  // Scope literal path matching to results of a known Memory operation.
  function scrubCopies(value: unknown, matchText = false, depth = 0): unknown {
    if (depth > 120) throw new Error("Memory copy exceeds the supported nesting depth.");
    if (Array.isArray(value)) {
      return value.map(item => scrubCopies(item, matchText, depth + 1)).filter(item => item !== OMIT);
    }
    const item = document(value);
    if (item && Object.getPrototypeOf(item) === Object.prototype) {
      if (selectedRecord(item)) return OMIT;
      return Object.fromEntries(Object.entries(item).map(([key, contents]) =>
        [key, scrubCopies(contents, matchText, depth + 1)]).filter(([, contents]) => contents !== OMIT));
    }
    if (matchText && typeof value === "string") {
      if (containsPath(value)) return OMIT;
      const start = value.trimStart()[0];
      if (start === "{" || start === "[") {
        let parsed: unknown;
        try { parsed = parseMemoryJson(value); }
        catch { return value; }
        const scrubbed = scrubCopies(parsed, true, depth + 1);
        if (scrubbed === OMIT) return OMIT;
        if (stringifyMemoryJson(parsed) !== stringifyMemoryJson(scrubbed)) return stringifyMemoryJson(scrubbed);
      }
    }
    return value;
  }

  function scrubConversation(value: unknown): unknown {
    const conversation = document(value);
    if (!conversation || !Array.isArray(conversation.messages)) return value;
    const calls = new Map<string, boolean>();
    const isMemoryCall = (part: Document) => {
      const source = part.source_id ?? "internal";
      return (source === "internal" || source === "memory") &&
        typeof part.name === "string" && /^memory_(?:read|list|search|history)$/.test(part.name);
    };
    const messages = conversation.messages.map(raw => {
      const row = document(raw);
      if (!row) return raw;
      const nested = document(row.message);
      const message = nested ?? row;
      const content = Array.isArray(message.content) ? message.content : [];
      for (const candidate of [...content, ...Array.isArray(message.tool_calls) ? message.tool_calls : []]) {
        const call = document(candidate);
        if (!call || typeof call.id !== "string" || !isMemoryCall(call)) continue;
        calls.set(call.id, containsPath(document(call.arguments)?.path));
      }
      let cleanContent: unknown = message.content;
      if (message.role === "tool" && typeof message.tool_call_id === "string" &&
          !content.some(part => document(part)?.type === "tool_result") && calls.has(message.tool_call_id)) {
        const scrubbed = calls.get(message.tool_call_id) ? OMIT : scrubCopies(message.content, true);
        cleanContent = scrubbed === OMIT ? [{ type: "tool_result", tool_call_id: message.tool_call_id,
          result: { purged: true } }] : scrubbed;
      } else if (Array.isArray(message.content)) {
        cleanContent = content.map(rawPart => {
          const part = document(rawPart);
          if (!part || part.type !== "tool_result" || typeof part.tool_call_id !== "string" ||
              !calls.has(part.tool_call_id)) return rawPart;
          // For a re-created path, a live tagged revision remains available.
          const result = document(part.result);
          const untagged = result?.revision === undefined && result?.id === undefined;
          const scrubbed = calls.get(part.tool_call_id) && untagged && !Array.isArray(part.result)
            ? OMIT : scrubCopies(part.result, true);
          return { ...part, result: scrubbed === OMIT ? { purged: true } : scrubbed };
        });
      }
      const next = { ...message, content: cleanContent };
      return nested ? { ...row, message: next } : next;
    });
    const metadata = document(conversation.metadata);
    const index = Array.isArray(metadata?.message_index) ? metadata.message_index.map((raw, offset) => {
      const detail = document(raw);
      const message = document(messages[offset]);
      return detail && message ? { ...detail, content: message.content } : raw;
    }) : undefined;
    return { ...conversation, messages, ...(index ? { metadata: { ...metadata, message_index: index } } : {}) };
  }

  return { containsPath, containsRevision, containsConversation, scrubConversation };
}

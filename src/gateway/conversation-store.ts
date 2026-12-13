declare const require: (id: string) => any;

const crypto = require("crypto") as {
  randomUUID?: () => string;
  randomBytes(size: number): { toString(encoding: string): string };
};

import { isDeepStrictEqual } from "node:util";
import {
  type CanonicalMessage,
  type ContentPart,
  type GatewayConversationDetail,
  type GatewayConversationMessage,
  type GatewayConversationSummary,
  type MessageRole
} from "../types/contracts";

interface MemoryRecord<TValue = unknown> {
  key: string;
  value: TValue;
  created_at: string;
  updated_at: string;
  revision?: string;
}

interface MemoryListQuery {
  prefix?: string;
}

interface PersistedConversationValue {
  conversation_id: string;
  messages: CanonicalMessage[];
  metadata: Record<string, unknown>;
}

interface PersistedConversationMessage {
  message_id: string;
  role: MessageRole;
  content: string | ContentPart[];
  created_at?: string;
  model?: string;
  provider?: string;
  metadata?: Record<string, unknown>;
  extensions?: Record<string, unknown>;
  turn?: { status: "pending" } | GatewayTurnOutcome;
}

export type GatewayTurnOutcome =
  | { status: "completed" }
  | { status: "failed"; code: string; message: string };

export class GatewayConversationNotFoundError extends Error {
  constructor() {
    super("Conversation was not found.");
  }
}

export interface GatewayMemoryContract {
  list<TValue = unknown>(query?: MemoryListQuery): Promise<MemoryRecord<TValue>[]>;
  read?<TValue = unknown>(key: string): Promise<MemoryRecord<TValue> | null>;
  write?<TValue = unknown>(key: string, value: TValue): Promise<MemoryRecord<TValue>>;
  getConversation?(
    conversationId: string
  ): Promise<MemoryRecord<PersistedConversationValue> | null>;
  saveConversation?(
    conversationId: string,
    messages: CanonicalMessage[],
    metadata?: Record<string, unknown>,
    expectedRevision?: string,
    signal?: AbortSignal
  ): Promise<MemoryRecord<PersistedConversationValue>>;
}

export interface ConversationStoreConfig {
  memory: GatewayMemoryContract;
  conversation_id_factory?: () => string;
  message_id_factory?: () => string;
}

export interface AppendConversationMessageResult {
  conversation_id: string;
  message_id: string;
  messages: CanonicalMessage[];
}

export interface AppendConversationMessagesResult {
  conversation_id: string;
  message_ids: string[];
  messages: CanonicalMessage[];
}

export interface GatewayConversationStore {
  createConversation(metadata?: Record<string, unknown>, signal?: AbortSignal): Promise<{ conversation_id: string }>;
  hasConversation(conversationId: string): Promise<boolean>;
  getConversationMessages(conversationId: string): Promise<CanonicalMessage[] | null>;
  startTurn(
    conversationId: string | undefined,
    content: ContentPart[],
    metadata?: Record<string, unknown>,
    signal?: AbortSignal,
    reserveNew?: (conversationId: string) => void
  ): Promise<AppendConversationMessageResult & { incomplete_turns: ReadonlySet<number> }>;
  finishTurn(
    conversationId: string,
    userMessageId: string,
    messages: CanonicalMessage[],
    outcome: GatewayTurnOutcome,
    provenance: { model: string; provider: string },
    signal?: AbortSignal
  ): Promise<AppendConversationMessagesResult>;
  appendMessage(
    conversationId: string,
    role: "user" | "assistant",
    content: string | ContentPart[],
    provenance?: { model: string; provider: string },
    signal?: AbortSignal
  ): Promise<AppendConversationMessageResult>;
  appendMessages(
    conversationId: string,
    messages: CanonicalMessage[],
    provenance?: { model: string; provider: string },
    signal?: AbortSignal
  ): Promise<AppendConversationMessagesResult>;
  listConversations(): Promise<GatewayConversationSummary[]>;
  getConversationDetail(conversationId: string): Promise<GatewayConversationDetail | null>;
}

const CONVERSATION_PREFIX = "conversations/";
const MESSAGE_INDEX_KEY = "message_index";

function createIdentifier(prefix: string): string {
  const uuid = typeof crypto.randomUUID === "function" ? crypto.randomUUID() : undefined;
  if (uuid) {
    return `${prefix}_${uuid}`;
  }
  const random = crypto.randomBytes(10).toString("hex");
  return `${prefix}_${Date.now().toString(36)}_${random}`;
}

function toConversationKey(conversationId: string): string {
  return `${CONVERSATION_PREFIX}${conversationId}`;
}

function isObjectLike(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function isValidRole(value: unknown): value is MessageRole {
  return value === "system" || value === "user" || value === "assistant" || value === "tool";
}

function isCanonicalMessage(value: unknown): value is CanonicalMessage {
  if (!isObjectLike(value)) {
    return false;
  }
  return isValidRole(value.role) && (typeof value.content === "string" || Array.isArray(value.content));
}

function normalizeCanonicalMessages(value: unknown): CanonicalMessage[] {
  if (!Array.isArray(value)) {
    return [];
  }
  return value.filter((entry) => isCanonicalMessage(entry));
}

function readMessageIndex(metadata: Record<string, unknown>): PersistedConversationMessage[] {
  const raw = metadata[MESSAGE_INDEX_KEY];
  if (!Array.isArray(raw)) {
    return [];
  }

  const parsed: PersistedConversationMessage[] = [];
  for (const candidate of raw) {
    if (!isObjectLike(candidate)) {
      continue;
    }
    if (
      typeof candidate.message_id !== "string" ||
      !isValidRole(candidate.role) ||
      (typeof candidate.content !== "string" && !Array.isArray(candidate.content))
    ) {
      continue;
    }
    const turn = candidate.turn;
    parsed.push({
      message_id: candidate.message_id,
      role: candidate.role,
      content: candidate.content,
      ...(typeof candidate.created_at === "string" ? { created_at: candidate.created_at } : {}),
      ...(typeof candidate.model === "string" ? { model: candidate.model } : {}),
      ...(typeof candidate.provider === "string" ? { provider: candidate.provider } : {}),
      ...(isObjectLike(candidate.metadata) ? { metadata: candidate.metadata } : {}),
      ...(isObjectLike(candidate.extensions) ? { extensions: candidate.extensions } : {}),
      ...(isObjectLike(turn) && (turn.status === "pending" || turn.status === "completed")
        ? { turn: { status: turn.status } }
        : isObjectLike(turn) && turn.status === "failed" &&
            typeof turn.code === "string" && typeof turn.message === "string"
          ? { turn: { status: "failed", code: turn.code, message: turn.message } }
          : {})
    });
  }

  return parsed;
}

function alignedMessageIndex(record: MemoryRecord<PersistedConversationValue>): PersistedConversationMessage[] {
  const metadata = readMessageIndex(record.value.metadata);
  return record.value.messages.map((message, index) => {
    const persisted = metadata[index];
    if (persisted?.role === message.role && isDeepStrictEqual(persisted.content, message.content)) {
      return persisted;
    }
    return {
      message_id: `${record.value.conversation_id}-msg-${index + 1}`,
      role: message.role,
      content: message.content,
      created_at: record.created_at
    };
  });
}

function normalizeConversationRecord(
  record: MemoryRecord<unknown> | null
): MemoryRecord<PersistedConversationValue> | null {
  if (!record || !isObjectLike(record.value)) {
    return null;
  }

  const value = record.value;
  if (
    typeof value.conversation_id !== "string" ||
    !Array.isArray(value.messages) ||
    !isObjectLike(value.metadata)
  ) {
    return null;
  }

  return {
    key: record.key,
    created_at: record.created_at,
    updated_at: record.updated_at,
    revision: record.revision,
    value: {
      conversation_id: value.conversation_id,
      messages: normalizeCanonicalMessages(value.messages),
      metadata: value.metadata
    }
  };
}

function toConversationSummary(
  record: MemoryRecord<PersistedConversationValue>
): GatewayConversationSummary {
  return {
    id: record.value.conversation_id,
    created_at: record.created_at,
    updated_at: record.updated_at,
    message_count: record.value.messages.length
  };
}

function toConversationMessage(
  conversationId: string,
  message: CanonicalMessage,
  index: number,
  persistedIndex: PersistedConversationMessage[],
  fallbackCreatedAt: string
): GatewayConversationMessage {
  const persisted = persistedIndex[index];
  const fallbackId = `${conversationId}-msg-${index + 1}`;
  const extensions = { ...message.extensions, ...persisted?.extensions };
  if (persisted?.turn && persisted.turn.status !== "completed") extensions["paa.turn"] = persisted.turn;

  return {
    id: persisted?.message_id ?? fallbackId,
    role: message.role,
    content: typeof message.content === "string" ? [{ type: "text", text: message.content }] : message.content,
    created_at: persisted?.created_at ?? fallbackCreatedAt,
    ...(persisted?.metadata ? { metadata: persisted.metadata } : {}),
    ...(Object.keys(extensions).length > 0 ? { extensions } : {}),
    ...(message.role === "tool" && message.tool_call_id ? { tool_call_id: message.tool_call_id } : {}),
    ...(message.role === "assistant"
      ? { model: persisted?.model ?? "unknown", provider: persisted?.provider ?? "unknown" }
      : {})
  };
}

function createUserOrAssistantMessage(role: "user" | "assistant", content: string | ContentPart[]): CanonicalMessage {
  return {
    role,
    content: typeof content === "string" ? [{ type: "text", text: content }] : content
  };
}

export function createGatewayConversationStore(config: ConversationStoreConfig): GatewayConversationStore {
  if (!config?.memory) {
    throw new Error("Conversation store requires a memory contract.");
  }

  const createConversationId = config.conversation_id_factory ?? (() => createIdentifier("conv"));
  const createMessageId = config.message_id_factory ?? (() => createIdentifier("msg"));

  async function readConversation(
    conversationId: string
  ): Promise<MemoryRecord<PersistedConversationValue> | null> {
    if (typeof config.memory.getConversation === "function") {
      const stored = await config.memory.getConversation(conversationId);
      return normalizeConversationRecord(stored);
    }

    if (typeof config.memory.read === "function") {
      const stored = await config.memory.read<PersistedConversationValue>(toConversationKey(conversationId));
      return normalizeConversationRecord(stored);
    }

    return null;
  }

  async function saveConversation(
    conversationId: string,
    messages: CanonicalMessage[],
    metadata: Record<string, unknown>,
    expectedRevision?: string,
    signal?: AbortSignal
  ): Promise<MemoryRecord<PersistedConversationValue>> {
    if (typeof config.memory.saveConversation === "function") {
      return config.memory.saveConversation(conversationId, messages, metadata, expectedRevision, signal);
    }

    if (typeof config.memory.write !== "function") {
      throw new Error("Memory contract must provide saveConversation or write.");
    }

    signal?.throwIfAborted();
    return config.memory.write<PersistedConversationValue>(toConversationKey(conversationId), {
      conversation_id: conversationId,
      messages,
      metadata
    });
  }

  function indexMessages(
    messages: CanonicalMessage[],
    provenance?: { model: string; provider: string }
  ): PersistedConversationMessage[] {
    return messages.map((message) => {
      if (message.role === "assistant" && (!provenance?.model?.trim() || !provenance.provider?.trim())) {
        throw new Error("Assistant replies require model and provider provenance.");
      }
      return {
        message_id: createMessageId(),
        role: message.role,
        content: message.content,
        created_at: new Date().toISOString(),
        ...(message.role === "assistant" ? provenance : {})
      };
    });
  }

  return {
    async createConversation(metadata: Record<string, unknown> = {}, signal?: AbortSignal): Promise<{ conversation_id: string }> {
      const conversationId = createConversationId();
      const initialMetadata: Record<string, unknown> = {
        ...metadata,
        [MESSAGE_INDEX_KEY]: []
      };

      await saveConversation(conversationId, [], initialMetadata, undefined, signal);
      return { conversation_id: conversationId };
    },

    async hasConversation(conversationId: string): Promise<boolean> {
      const record = await readConversation(conversationId);
      return Boolean(record);
    },

    async getConversationMessages(conversationId: string): Promise<CanonicalMessage[] | null> {
      const record = await readConversation(conversationId);
      if (!record) {
        return null;
      }
      return [...record.value.messages];
    },

    async startTurn(conversationId, content, clientMetadata, signal, reserveNew) {
      const existing = conversationId ? await readConversation(conversationId) : null;
      if (conversationId && !existing) throw new GatewayConversationNotFoundError();
      const id = conversationId ?? createConversationId();
      if (!conversationId) reserveNew?.(id);
      const userMessage = createUserOrAssistantMessage("user", content);
      const [entry] = indexMessages([userMessage]);
      entry.turn = { status: "pending" };
      entry.metadata = clientMetadata;
      const messageIndex = existing ? alignedMessageIndex(existing) : [];
      const incompleteTurns = new Set<number>();
      for (const [index, message] of messageIndex.entries()) {
        if (message.turn && message.turn.status !== "completed") incompleteTurns.add(index);
      }
      const messages = [...(existing?.value.messages ?? []), userMessage];
      const metadata = {
        ...(existing?.value.metadata ?? clientMetadata),
        [MESSAGE_INDEX_KEY]: [...messageIndex, entry]
      };
      await saveConversation(id, messages, metadata, existing?.revision ?? existing?.updated_at, signal);
      return { conversation_id: id, message_id: entry.message_id, messages, incomplete_turns: incompleteTurns };
    },

    async finishTurn(conversationId, userMessageId, messages, outcome, provenance, signal) {
      const existing = await readConversation(conversationId);
      if (!existing) throw new GatewayConversationNotFoundError();
      const messageIndex = alignedMessageIndex(existing);
      const userIndex = messageIndex.findIndex((entry) => entry.message_id === userMessageId && entry.role === "user");
      if (userIndex === -1 || messageIndex[userIndex].turn?.status !== "pending") {
        throw new Error("Conversation turn is no longer pending.");
      }
      const outputIndex = indexMessages(messages, provenance);
      messageIndex[userIndex] = { ...messageIndex[userIndex], turn: outcome };
      messageIndex.splice(userIndex + 1, 0, ...outputIndex);
      const nextMessages = [...existing.value.messages];
      nextMessages.splice(userIndex + 1, 0, ...messages);
      const metadata = { ...existing.value.metadata, [MESSAGE_INDEX_KEY]: messageIndex };
      await saveConversation(conversationId, nextMessages, metadata, existing.revision ?? existing.updated_at, signal);
      return {
        conversation_id: conversationId,
        message_ids: outputIndex.map((entry) => entry.message_id),
        messages: nextMessages
      };
    },

    async appendMessages(
      conversationId: string,
      messages: CanonicalMessage[],
      provenance?: { model: string; provider: string },
      signal?: AbortSignal
    ): Promise<AppendConversationMessagesResult> {
      if (!Array.isArray(messages) || messages.length === 0) {
        throw new Error("At least one conversation message is required.");
      }
      const appendedIndex = indexMessages(messages, provenance);
      const existing = await readConversation(conversationId);
      if (!existing) {
        throw new Error(`Conversation not found: ${conversationId}`);
      }

      const nextMessages = [...existing.value.messages, ...messages];
      const metadata = {
        ...existing.value.metadata,
        [MESSAGE_INDEX_KEY]: [...alignedMessageIndex(existing), ...appendedIndex]
      };

      await saveConversation(conversationId, nextMessages, metadata, existing.revision ?? existing.updated_at, signal);

      return {
        conversation_id: conversationId,
        message_ids: appendedIndex.map((entry) => entry.message_id),
        messages: nextMessages
      };
    },

    async appendMessage(
      conversationId: string,
      role: "user" | "assistant",
      content: string | ContentPart[],
      provenance?: { model: string; provider: string },
      signal?: AbortSignal
    ): Promise<AppendConversationMessageResult> {
      const nextMessage = createUserOrAssistantMessage(role, content);
      const result = await this.appendMessages(conversationId, [nextMessage], provenance, signal);
      return {
        conversation_id: result.conversation_id,
        message_id: result.message_ids[0],
        messages: result.messages
      };
    },

    async listConversations(): Promise<GatewayConversationSummary[]> {
      const records = await config.memory.list<PersistedConversationValue>({ prefix: CONVERSATION_PREFIX });
      const conversations = records
        .map((record) => normalizeConversationRecord(record as MemoryRecord<unknown>))
        .filter((record): record is MemoryRecord<PersistedConversationValue> => Boolean(record))
        .map((record) => toConversationSummary(record))
        .sort((left, right) => right.updated_at.localeCompare(left.updated_at));

      return conversations;
    },

    async getConversationDetail(conversationId: string): Promise<GatewayConversationDetail | null> {
      const record = await readConversation(conversationId);
      if (!record) {
        return null;
      }

      const messageIndex = alignedMessageIndex(record);
      const messages = record.value.messages.map((message, index) =>
        toConversationMessage(conversationId, message, index, messageIndex, record.created_at)
      );

      return {
        id: conversationId,
        messages,
        ...(typeof record.value.metadata.title === "string" ? { title: record.value.metadata.title } : {}),
        created_at: record.created_at,
        updated_at: record.updated_at
      };
    }
  };
}

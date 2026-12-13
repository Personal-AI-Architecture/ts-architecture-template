import type { ToolDefinition } from "../types/contracts";
import { withOutboundNetworkPermit } from "../types/network";
import { parseMemoryJson, stringifyMemoryJson } from "../types/json";

export interface McpToolSourceConfig {
  id: string;
  url: string;
  headers?: Record<string, string>;
}

export interface McpToolSource {
  discover(signal?: AbortSignal): Promise<ToolDefinition[]>;
  call(name: string, arguments_: Record<string, unknown>, signal?: AbortSignal): Promise<unknown>;
}

type McpResult = Record<string, unknown>;
type McpSend = (method: string, params?: McpResult, signal?: AbortSignal) => Promise<McpResult>;
const PROTOCOL_VERSION = "2025-03-26";

export function readMcpResult(value: unknown, id: number): McpResult {
  const response = value as { jsonrpc?: string; id?: number; error?: unknown; result?: McpResult };
  if (response?.jsonrpc !== "2.0" || response.id !== id || response.error ||
      !response.result || typeof response.result !== "object" || Array.isArray(response.result)) {
    throw new Error("MCP response was invalid or returned an error.");
  }
  return response.result;
}

export async function initializeMcp(send: McpSend, signal?: AbortSignal): Promise<void> {
  await send("initialize", {
    protocolVersion: PROTOCOL_VERSION,
    capabilities: {},
    clientInfo: { name: "paa-template", version: "0.1.0" }
  }, signal);
  await send("notifications/initialized", undefined, signal);
}

/** The configured identity is authoritative; an MCP server never supplies it. */
export async function listMcpTools(id: string, send: McpSend, signal?: AbortSignal): Promise<ToolDefinition[]> {
  const definitions: ToolDefinition[] = [];
  const names = new Set<string>();
  const cursors = new Set<string>();
  let cursor: string | undefined;
  do {
    const result = await send("tools/list", cursor ? { cursor } : {}, signal);
    for (const entry of Array.isArray(result.tools) ? result.tools : []) {
      if (typeof entry?.name !== "string" || !/^[A-Za-z0-9_-]+$/.test(entry.name) ||
          id.length + entry.name.length + 2 > 64 || names.has(entry.name)) {
        throw new Error("Invalid or duplicate MCP tool name.");
      }
      names.add(entry.name);
      definitions.push({
        name: entry.name, description: typeof entry.description === "string" ? entry.description : "",
        parameters: typeof entry.inputSchema === "object" && entry.inputSchema !== null ? entry.inputSchema : {},
        source: id, source_kind: "mcp", category: "discoverable"
      });
    }
    cursor = typeof result.nextCursor === "string" && result.nextCursor ? result.nextCursor : undefined;
    if (cursor) {
      if (cursors.has(cursor) || cursors.size >= 32) throw new Error("MCP discovery pagination exceeded its limit.");
      cursors.add(cursor);
    }
  } while (cursor);
  return definitions;
}

async function readMcpStream(response: Response, id: number): Promise<McpResult> {
  const reader = response.body?.getReader();
  if (!reader) throw new Error("MCP response has no event stream.");
  const decoder = new TextDecoder();
  let pending = "";
  let data: string[] = [];
  let bytes = 0;
  try {
    while (true) {
      const chunk = await reader.read();
      bytes += chunk.value?.byteLength ?? 0;
      if (bytes > 1024 * 1024) throw new Error("MCP response exceeded its size limit.");
      pending += decoder.decode(chunk.value, { stream: !chunk.done });
      let newline: number;
      while ((newline = pending.indexOf("\n")) !== -1) {
        const line = pending.slice(0, newline).replace(/\r$/, "");
        pending = pending.slice(newline + 1);
        if (line.startsWith("data:")) data.push(line.slice(5).replace(/^ /, ""));
        if (!line && data.length) {
          const message = parseMemoryJson(data.join("\n"));
          if (message?.id === id) return readMcpResult(message, id);
          data = [];
        }
      }
      if (chunk.done) throw new Error("MCP event stream ended before its response.");
    }
  } finally {
    void reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}

export function createMcpToolSource(config: McpToolSourceConfig, transport: typeof fetch = fetch): McpToolSource {
  if (!config.id.trim() || !/^https?:\/\//.test(config.url)) throw new Error("Invalid MCP source configuration.");
  let sessionId: string | undefined;
  let initialization: Promise<void> | undefined;
  let nextId = 1;
  let knownNames = new Set<string>();

  async function send(method: string, params?: McpResult, signal?: AbortSignal): Promise<McpResult> {
    signal?.throwIfAborted();
    const notification = method === "notifications/initialized";
    const id = nextId++;
    const response = await withOutboundNetworkPermit({ channel: "tool", operation: method, target: config.url }, () => transport(config.url, {
      method: "POST",
      redirect: "error",
      signal,
      headers: {
        ...config.headers,
        Accept: "application/json, text/event-stream",
        "Content-Type": "application/json",
        "MCP-Protocol-Version": PROTOCOL_VERSION,
        ...(sessionId ? { "Mcp-Session-Id": sessionId } : {})
      },
      body: stringifyMemoryJson({ jsonrpc: "2.0", ...(notification ? {} : { id, params: params ?? {} }), method })
    }));
    if (!response.ok) throw new Error(`MCP request failed (${response.status}).`);
    sessionId = response.headers.get("Mcp-Session-Id") ?? sessionId;
    if (notification) return {};
    if (response.headers.get("content-type")?.includes("text/event-stream")) return readMcpStream(response, id);
    return readMcpResult(parseMemoryJson(await response.text()), id);
  }

  return {
    async discover(signal) {
      initialization ??= initializeMcp(send, signal).catch((error) => {
        initialization = undefined;
        sessionId = undefined;
        throw error;
      });
      await initialization;
      const definitions = await listMcpTools(config.id, send, signal);
      knownNames = new Set(definitions.map(({ name }) => name));
      return definitions;
    },
    async call(name, arguments_, signal) {
      if (!knownNames.has(name)) throw new Error("Tool was not discovered from this source.");
      return send("tools/call", { name, arguments: arguments_ }, signal);
    }
  };
}

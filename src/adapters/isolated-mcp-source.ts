import { execFile, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { createInterface } from "node:readline";
import { initializeMcp, listMcpTools, readMcpResult, type McpToolSource } from "./mcp-tool-source";
import { parseMemoryJson, stringifyMemoryJson } from "../types/json";

interface IsolatedMcpConfig {
  id: string;
  image: string;
  scope_directory?: string;
}

const TIMEOUT_MS = 15_000;
const OUTPUT_LIMIT = 1024 * 1024;

export function createIsolatedMcpSource(config: IsolatedMcpConfig): McpToolSource {
  if (!/^[A-Za-z0-9][A-Za-z0-9._/:@-]*$/.test(config.image)) throw new Error("Invalid MCP container image.");
  let knownNames = new Set<string>();

  async function run<T>(work: (send: Send) => Promise<T>, signal?: AbortSignal): Promise<T> {
    signal?.throwIfAborted();
    const name = `paa-mcp-${randomUUID()}`;
    const args = [
      "run", "--rm", "--interactive", "--name", name, "--pull=never",
      "--network=none", "--ipc=none", "--read-only", "--cap-drop=ALL",
      "--security-opt=no-new-privileges", "--user=65532:65532",
      "--pids-limit=64", "--memory=256m", "--cpus=1",
      "--tmpfs", "/tmp:rw,noexec,nosuid,nodev,size=16m"
    ];
    if (config.scope_directory) {
      args.push("--mount", `type=bind,src=${config.scope_directory},dst=/workspace,readonly,bind-recursive=disabled`);
    }
    const child = spawn("docker", [...args, config.image], { stdio: ["pipe", "pipe", "ignore"] });
    const lines = createInterface({ input: child.stdout });
    let nextId = 0;
    let bytes = 0;
    let failed: Error | undefined;
    let pending: {
      id: number;
      resolve: (value: Record<string, unknown>) => void;
      reject: (error: Error) => void;
    } | undefined;
    const fail = (error: Error) => {
      failed ??= error;
      pending?.reject(failed);
    };
    const abort = () => fail(new Error("Isolated MCP operation was cancelled."));
    const timeout = setTimeout(() => fail(new Error("Isolated MCP operation timed out.")), TIMEOUT_MS);
    signal?.addEventListener("abort", abort, { once: true });
    if (signal?.aborted) abort();
    child.on("error", () => fail(new Error("Docker is unavailable for the isolated MCP source.")));
    child.stdin.on("error", () => fail(new Error("Isolated MCP source closed its input.")));
    child.stdout.on("data", (chunk: Buffer) => {
      bytes += chunk.length;
      if (bytes > OUTPUT_LIMIT) fail(new Error("Isolated MCP output exceeded its limit."));
    });
    const closed = new Promise<void>((resolve) => child.once("close", () => {
      fail(new Error("Isolated MCP process exited."));
      resolve();
    }));
    lines.on("line", (line) => {
      if (Buffer.byteLength(line) > OUTPUT_LIMIT) {
        fail(new Error("Isolated MCP output exceeded its limit."));
        return;
      }
      if (failed || !pending) return;
      try {
        const message = parseMemoryJson(line);
        if (message?.id !== pending.id) return;
        const value = readMcpResult(message, pending.id);
        pending.resolve(value);
      } catch (error) {
        pending.reject(error as Error);
      }
      pending = undefined;
    });

    async function send(method: string, params?: Record<string, unknown>): Promise<Record<string, unknown>> {
      if (failed) throw failed;
      if (method === "notifications/initialized") {
        child.stdin.write(stringifyMemoryJson({ jsonrpc: "2.0", method }) + "\n");
        return {};
      }
      const id = ++nextId;
      return new Promise((resolve, reject) => {
        pending = { id, resolve, reject };
        child.stdin.write(stringifyMemoryJson({ jsonrpc: "2.0", id, method, params: params ?? {} }) + "\n");
      });
    }

    try {
      await initializeMcp(send, signal);
      return await work(send);
    } finally {
      clearTimeout(timeout);
      signal?.removeEventListener("abort", abort);
      lines.close();
      child.stdin.end();
      child.kill();
      await closed;
      await new Promise<void>((resolve) => {
        execFile("docker", ["rm", "--force", "--volumes", name], { timeout: 3000 }, () => resolve());
      });
    }
  }

  return {
    async discover(signal) {
      const definitions = await run((send) => listMcpTools(config.id, send, signal), signal);
      knownNames = new Set(definitions.map(({ name }) => name));
      return definitions;
    },
    async call(name, arguments_, signal) {
      if (!knownNames.has(name)) throw new Error("Tool was not discovered from this source.");
      return run((send) => send("tools/call", { name, arguments: arguments_ }), signal);
    }
  };
}

type Send = (method: string, params?: Record<string, unknown>) => Promise<Record<string, unknown>>;

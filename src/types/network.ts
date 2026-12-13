declare const require: (id: string) => any;

import { isIPv4 } from "node:net";

const asyncHooks = require("node:async_hooks") as {
  AsyncLocalStorage: new <TStore>() => {
    getStore(): TStore | undefined;
    run<TResult>(store: TStore, callback: () => TResult): TResult;
  };
};
const httpModule = require("node:http") as {
  request?: (...args: unknown[]) => unknown;
  get?: (...args: unknown[]) => unknown;
};
const httpsModule = require("node:https") as {
  request?: (...args: unknown[]) => unknown;
  get?: (...args: unknown[]) => unknown;
};

export interface OutboundNetworkPermit {
  channel: "provider" | "tool";
  operation: string;
  target: string;
}

export interface CredentialBinding {
  service: string;
  destination: string;
  purpose: string;
}

export class CredentialBindingError extends Error {
  constructor() {
    super("The credential is unavailable for the selected service, destination or purpose.");
    this.name = "CredentialBindingError";
  }
}

const permitStore = new asyncHooks.AsyncLocalStorage<OutboundNetworkPermit>();
let guardInstalled = false;

export function isLoopbackHost(host: string): boolean {
  return host === "localhost" || host === "::1" || host === "[::1]" || (host.startsWith("127.") && isIPv4(host));
}

export function requireProtectedEndpoint(value: string): void {
  const url = new URL(value);
  if (url.username || url.password || url.hash ||
      !(url.protocol === "https:" || (url.protocol === "http:" && isLoopbackHost(url.hostname)))) {
    throw new Error("Provider and tool endpoints require HTTPS outside loopback.");
  }
}

function getGlobalLike(): { [key: string]: unknown } {
  return globalThis as { [key: string]: unknown };
}

function getPermit(): OutboundNetworkPermit | undefined {
  return permitStore.getStore();
}

function assertPermit(): void {
  const permit = getPermit();
  if (!permit) {
    throw new Error("Outbound network call blocked. Explicit provider/tool permit is required.");
  }
}

function wrapCallableHost(host: { [key: string]: unknown }, key: "request" | "get"): void {
  const existing = host[key];
  if (typeof existing !== "function") {
    return;
  }

  const marker = existing as { __security_wrapped__?: boolean };
  if (marker.__security_wrapped__) {
    return;
  }

  const original = existing as (...args: unknown[]) => unknown;
  const wrapped = (...args: unknown[]): unknown => {
    assertPermit();
    return original(...args);
  };

  (wrapped as { __security_wrapped__?: boolean }).__security_wrapped__ = true;
  host[key] = wrapped;
}

export function withOutboundNetworkPermit<TResult>(
  permit: OutboundNetworkPermit,
  work: () => Promise<TResult> | TResult
): Promise<TResult> | TResult {
  return permitStore.run(permit, work);
}

export function currentOutboundNetworkPermit(): OutboundNetworkPermit | undefined {
  return getPermit();
}

export function installOutboundNetworkGuard(): void {
  if (guardInstalled) {
    return;
  }

  const globalLike = getGlobalLike();
  const candidate = globalLike["fetch"];
  if (typeof candidate !== "function") {
    guardInstalled = true;
    return;
  }

  const original = candidate as (...args: unknown[]) => Promise<unknown>;
  const wrapped = async (...args: unknown[]): Promise<unknown> => {
    assertPermit();
    return original(...args);
  };

  globalLike["fetch"] = wrapped;
  wrapCallableHost(httpModule as { [key: string]: unknown }, "request");
  wrapCallableHost(httpModule as { [key: string]: unknown }, "get");
  wrapCallableHost(httpsModule as { [key: string]: unknown }, "request");
  wrapCallableHost(httpsModule as { [key: string]: unknown }, "get");
  guardInstalled = true;
}

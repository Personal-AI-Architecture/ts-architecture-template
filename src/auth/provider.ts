import * as crypto from "node:crypto";
import { promises as fs } from "node:fs";
import * as path from "node:path";
import { type AgentLoopActorHeaders, type AuthContext } from "../types/contracts";
import { emitAuditLog, type StructuredAuditRecord } from "../types/audit";
import { combineAbortSignals } from "../types/cancellation";

export interface AuthRequest {
  headers?: Record<string, string | string[] | undefined>;
  correlation_id?: string;
}

export interface AuthorizationRequest {
  resource: string;
  action: string;
}

export interface AuthSeedActor {
  actor_id: string;
  token: string;
  permissions: string[];
  display_name?: string;
  metadata?: Record<string, unknown>;
  disabled?: boolean;
}

export interface AuthPolicyRule {
  resource: string;
  action: string;
  required_permissions: string[];
}

export interface AuthApprovalRule {
  action: string;
  target: string;
  decision: "allow" | "deny" | "prompt";
}

interface PersistedAuthActor {
  actor_id: string;
  display_name?: string;
  permissions: string[];
  token_digest: string;
  metadata?: Record<string, unknown>;
  created_at: string;
  updated_at: string;
  disabled?: boolean;
}

interface PersistedAuthState {
  schema_version: number;
  initialized_at: string;
  updated_at: string;
  actors: PersistedAuthActor[];
  policies: AuthPolicyRule[];
  approval_rules?: AuthApprovalRule[];
}

export interface AuthActor {
  actor_id: string;
  permissions: string[];
  display_name?: string;
  metadata?: Record<string, unknown>;
  authenticated_at: string;
}

export interface AuthorizationResult {
  actor_id: string | null;
  resource: string;
  action: string;
  allowed: boolean;
  required_permissions: string[];
}

export interface AuthExportActor {
  actor_id: string;
  display_name?: string;
  permissions: string[];
  metadata?: Record<string, unknown>;
  created_at: string;
  updated_at: string;
  disabled?: boolean;
  identity?: AuthContext["actor"];
}

export interface AuthExportPayload {
  exported_at: string;
  auth_mode: string;
  schema_version: number;
  initialized_at: string;
  updated_at: string;
  actors: AuthExportActor[];
  policies: AuthPolicyRule[];
  approval_rules: AuthApprovalRule[];
  audit_records: StructuredAuditRecord[];
}

export interface AuthProviderConfig {
  state_root: string;
  auth_mode?: string;
  owner_actor_id?: string;
  seed_actors?: AuthSeedActor[];
  policies?: AuthPolicyRule[];
  approval_rules?: AuthApprovalRule[];
  export_audit_records?: () => Promise<StructuredAuditRecord[]>;
  context_ttl_ms?: number;
}

export interface AuthProvider {
  readonly auth_mode: string;
  assertAvailable(): Promise<void>;
  authenticate(request: AuthRequest): Promise<AuthActor | null>;
  findActor(actorId: string): Promise<AuthActor | null>;
  authorize(actor: AuthActor | null, access: AuthorizationRequest): Promise<AuthorizationResult>;
  inspectAuthorization(actorId: string, access: AuthorizationRequest): Promise<AuthorizationResult>;
  buildActorHeaders(actor: AuthActor): AgentLoopActorHeaders;
  issueContext(actor: AuthActor, correlationId: string): AuthContext;
  verifyContext(context: unknown): boolean;
  authorizeContext(context: unknown, access: AuthorizationRequest): Promise<boolean>;
  decideApproval(request: { action: string; target: string }): Promise<boolean>;
  approvalPolicy(request: { action: string; target: string }, exact?: boolean): Promise<AuthApprovalRule["decision"] | undefined>;
  setToolApproval(tool: string, decision: AuthApprovalRule["decision"], actor: AuthActor): Promise<void>;
  contextSignal(context: AuthContext): AbortSignal | undefined;
  revoke(actorId: string, requestingActor: AuthActor): Promise<boolean>;
  whoami(actor: AuthActor | null): AuthActor | null;
  exportState(): Promise<AuthExportPayload>;
}

export class AuthStateUnavailableError extends Error {
  readonly status_code = 503;
  readonly error_code = "auth_unavailable";

  constructor() {
    super("The authentication service is unavailable.");
  }
}

const AUTH_DIRECTORY = "auth";
const AUTH_STATE_FILE = "state.json";
const AUTH_SCHEMA_VERSION = 1;
const DISABLED_MODE = "disabled";
const SENSITIVE_KEY_PATTERN = /(secret|token|password|credential|digest|key)$/i;

function nowIso(): string {
  return new Date().toISOString();
}

function normalizeAuthMode(authMode: string | undefined): string {
  if (!authMode || authMode.trim().length === 0) {
    return "enforced";
  }
  return authMode.trim().toLowerCase();
}

function normalizePermissions(permissions: string[]): string[] {
  const values = new Set<string>();
  for (const permission of permissions) {
    if (typeof permission !== "string") {
      continue;
    }
    const normalized = permission.trim();
    if (normalized.length > 0) {
      values.add(normalized);
    }
  }
  return [...values].sort();
}

function hashToken(token: string): string {
  return crypto.createHash("sha256").update(token, "utf8").digest("hex");
}

function extractHeaderValue(
  headers: Record<string, string | string[] | undefined> | undefined,
  name: string
): string | undefined {
  if (!headers) {
    return undefined;
  }

  const targetName = name.toLowerCase();
  for (const [key, value] of Object.entries(headers)) {
    if (key.toLowerCase() !== targetName) {
      continue;
    }
    if (Array.isArray(value)) {
      return value.find((candidate) => typeof candidate === "string" && candidate.trim().length > 0);
    }
    return value;
  }

  return undefined;
}

function parseBearerToken(request: AuthRequest): string | null {
  const authorization = extractHeaderValue(request.headers, "authorization");
  if (authorization) {
    const match = /^Bearer\s+(.+)$/i.exec(authorization.trim());
    if (match && match[1].trim().length > 0) {
      return match[1].trim();
    }
  }

  const fallback = extractHeaderValue(request.headers, "x-auth-token");
  if (fallback && fallback.trim().length > 0) {
    return fallback.trim();
  }

  const apiKey = extractHeaderValue(request.headers, "x-api-key");
  if (apiKey && apiKey.trim().length > 0) {
    return apiKey.trim();
  }

  return null;
}

function isObjectLike(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function sanitizeForExport(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map((entry) => sanitizeForExport(entry));
  }

  if (!isObjectLike(value)) {
    return value;
  }

  const sanitized: Record<string, unknown> = {};
  for (const [key, nestedValue] of Object.entries(value)) {
    if (SENSITIVE_KEY_PATTERN.test(key)) {
      continue;
    }
    sanitized[key] = sanitizeForExport(nestedValue);
  }
  return sanitized;
}

function toAuthActor(record: PersistedAuthActor): AuthActor {
  return {
    actor_id: record.actor_id,
    permissions: normalizePermissions(record.permissions),
    display_name: record.display_name,
    metadata: record.metadata,
    authenticated_at: nowIso()
  };
}

function matchesPolicy(rule: AuthPolicyRule, access: AuthorizationRequest): boolean {
  const resourceMatch = rule.resource === "*" || rule.resource === access.resource;
  const actionMatch = rule.action === "*" || rule.action === access.action;
  return resourceMatch && actionMatch;
}

function hasPermission(actorPermissions: Set<string>, permission: string): boolean {
  if (actorPermissions.has("*")) {
    return true;
  }

  if (actorPermissions.has(permission)) {
    return true;
  }

  const split = permission.split(":");
  if (split.length === 2) {
    const [resource] = split;
    if (actorPermissions.has(`${resource}:*`)) {
      return true;
    }
  }

  return false;
}

function normalizePolicyRules(rules: AuthPolicyRule[] | undefined): AuthPolicyRule[] {
  if (!rules) {
    return [];
  }

  return rules
    .filter(
      (rule) =>
        typeof rule?.resource === "string" &&
        rule.resource.trim().length > 0 &&
        typeof rule?.action === "string" &&
        rule.action.trim().length > 0
    )
    .map((rule) => ({
      resource: rule.resource.trim(),
      action: rule.action.trim(),
      required_permissions: normalizePermissions(rule.required_permissions ?? [])
    }));
}

function validatePersistedState(value: unknown): PersistedAuthState {
  if (!value || typeof value !== "object") {
    throw new Error("Auth state file is invalid.");
  }

  const candidate = value as PersistedAuthState;
  if (!Array.isArray(candidate.actors) || !Array.isArray(candidate.policies)) {
    throw new Error("Auth state file is missing actors/policies arrays.");
  }

  return {
    schema_version:
      typeof candidate.schema_version === "number" ? candidate.schema_version : AUTH_SCHEMA_VERSION,
    initialized_at:
      typeof candidate.initialized_at === "string" && candidate.initialized_at.length > 0
        ? candidate.initialized_at
        : nowIso(),
    updated_at:
      typeof candidate.updated_at === "string" && candidate.updated_at.length > 0
        ? candidate.updated_at
        : nowIso(),
    actors: candidate.actors
      .filter(
        (actor) =>
          typeof actor?.actor_id === "string" &&
          actor.actor_id.trim().length > 0 &&
          typeof actor?.token_digest === "string" &&
          actor.token_digest.trim().length > 0
      )
      .map((actor) => ({
        actor_id: actor.actor_id.trim(),
        display_name: actor.display_name,
        permissions: normalizePermissions(actor.permissions ?? []),
        token_digest: actor.token_digest.trim(),
        metadata: isObjectLike(actor.metadata) ? actor.metadata : undefined,
        created_at: typeof actor.created_at === "string" ? actor.created_at : nowIso(),
        updated_at: typeof actor.updated_at === "string" ? actor.updated_at : nowIso(),
        disabled: Boolean(actor.disabled)
      })),
    policies: normalizePolicyRules(candidate.policies),
    approval_rules: Array.isArray(candidate.approval_rules) ? candidate.approval_rules.filter(rule =>
      typeof rule?.action === "string" && rule.action.length > 0 && typeof rule.target === "string" &&
      rule.target.length > 0 && (rule.decision === "allow" || rule.decision === "deny" || rule.decision === "prompt")) : undefined
  };
}

function createInitialState(config: AuthProviderConfig): PersistedAuthState {
  const timestamp = nowIso();
  const seenActorIds = new Set<string>();

  const actors = (config.seed_actors ?? []).map((seed) => {
    if (typeof seed.actor_id !== "string" || seed.actor_id.trim().length === 0) {
      throw new Error("Auth seed actors must include actor_id.");
    }
    if (typeof seed.token !== "string" || seed.token.trim().length === 0) {
      throw new Error(`Auth seed actor ${seed.actor_id} must include token.`);
    }

    const actorId = seed.actor_id.trim();
    if (seenActorIds.has(actorId)) {
      throw new Error(`Auth seed actor IDs must be unique. Duplicate: ${actorId}`);
    }
    seenActorIds.add(actorId);

    return {
      actor_id: actorId,
      display_name: seed.display_name,
      permissions: normalizePermissions(seed.permissions ?? []),
      token_digest: hashToken(seed.token.trim()),
      metadata: isObjectLike(seed.metadata) ? seed.metadata : undefined,
      created_at: timestamp,
      updated_at: timestamp,
      disabled: Boolean(seed.disabled)
    } satisfies PersistedAuthActor;
  });

  const policies = normalizePolicyRules(config.policies);

  return {
    schema_version: AUTH_SCHEMA_VERSION,
    initialized_at: timestamp,
    updated_at: timestamp,
    actors,
    policies,
    approval_rules: config.approval_rules
  };
}

async function writeState(statePath: string, state: PersistedAuthState): Promise<void> {
  const temporary = `${statePath}.${crypto.randomUUID()}.tmp`;
  try {
    await fs.writeFile(temporary, `${JSON.stringify(state, null, 2)}\n`, { encoding: "utf8", mode: 0o600, flag: "wx" });
    await fs.rename(temporary, statePath);
  } finally {
    await fs.rm(temporary, { force: true });
  }
}

/** Local recovery relies on owner control of Auth's state directory. */
export async function resetOwnerLogin(root: string, ownerActorId: string, replacementToken: string): Promise<void> {
  if (typeof replacementToken !== "string" || replacementToken.trim().length < 32) {
    throw new Error("Recovery requires a new randomly generated owner token of at least 32 characters.");
  }
  const statePath = path.join(root, AUTH_DIRECTORY, AUTH_STATE_FILE);
  const state = validatePersistedState(JSON.parse(await fs.readFile(statePath, "utf8")));
  const actor = state.actors.find((candidate) => candidate.actor_id === ownerActorId);
  if (!actor) throw new Error("Owner identity is missing from the saved Auth state.");
  const digest = hashToken(replacementToken.trim());
  if (state.actors.some((candidate) => candidate.token_digest === digest)) {
    throw new Error("The recovery token must differ from existing login credentials.");
  }
  const timestamp = nowIso();
  const replacement = { ...actor, token_digest: digest, disabled: false, updated_at: timestamp };
  await writeState(statePath, { ...state, actors: state.actors.map((candidate) =>
    candidate === actor ? replacement : candidate), updated_at: timestamp });
}

async function loadOrInitializeState(config: AuthProviderConfig): Promise<PersistedAuthState> {
  const authDirectory = path.join(config.state_root, AUTH_DIRECTORY);
  const statePath = path.join(authDirectory, AUTH_STATE_FILE);

  await fs.mkdir(authDirectory, { recursive: true, mode: 0o700 });

  try {
    const raw = await fs.readFile(statePath, "utf8");
    const parsed = JSON.parse(raw) as unknown;
    return validatePersistedState(parsed);
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
      throw new Error(`Unable to load auth state from ${statePath}: ${reason}`);
    }

    const initial = createInitialState(config);
    await writeState(statePath, initial);
    return initial;
  }
}

function requiredPermissionsForAccess(
  policies: AuthPolicyRule[],
  access: AuthorizationRequest
): string[] {
  const fromPolicies = policies
    .filter((policy) => matchesPolicy(policy, access))
    .flatMap((policy) => policy.required_permissions);

  if (fromPolicies.length > 0) {
    return normalizePermissions(fromPolicies);
  }

  return [`${access.resource}:${access.action}`];
}

function toSanitizedExportActor(record: PersistedAuthActor): AuthExportActor {
  return {
    actor_id: record.actor_id,
    display_name: record.display_name,
    permissions: normalizePermissions(record.permissions),
    metadata: sanitizeForExport(record.metadata) as Record<string, unknown> | undefined,
    created_at: record.created_at,
    updated_at: record.updated_at,
    disabled: Boolean(record.disabled)
  };
}

function buildDisabledModeActor(): AuthActor {
  return {
    actor_id: "auth-disabled",
    display_name: "Auth Disabled",
    permissions: ["*"],
    metadata: { mode: DISABLED_MODE },
    authenticated_at: nowIso()
  };
}

export async function createAuthProvider(config: AuthProviderConfig): Promise<AuthProvider> {
  if (!config.state_root || config.state_root.trim().length === 0) {
    throw new Error("Auth provider requires a state_root path.");
  }

  const authMode = normalizeAuthMode(config.auth_mode);
  const contextTtl = config.context_ttl_ms ?? 30 * 60 * 1000;
  if (!Number.isSafeInteger(contextTtl) || contextTtl < 1 || contextTtl > 24 * 60 * 60 * 1000) {
    throw new Error("Auth context expiry must be between 1 millisecond and 24 hours.");
  }
  const ownerActorId = config.owner_actor_id?.trim();
  if (config.owner_actor_id !== undefined && (!ownerActorId || authMode !== "enforced")) {
    throw new Error("Owner-only authentication requires an owner ID and enforced Auth.");
  }
  let state = await loadOrInitializeState(config);
  const owner = ownerActorId ?? state.actors[0]?.actor_id;
  if (!state.approval_rules && config.approval_rules) {
    state.approval_rules = config.approval_rules;
    await writeState(path.join(config.state_root, AUTH_DIRECTORY, AUTH_STATE_FILE), state);
  }
  const credentials = new WeakMap<AuthActor, string>();
  const issuedContexts = new WeakMap<AuthContext, AuthActor>();
  const contextSignals = new WeakMap<AuthContext, AbortSignal>();
  const actorSignals = new Map<string, { digest: string; controller: AbortController }>();
  let pendingChange = Promise.resolve();

  async function readLiveState(): Promise<PersistedAuthState> {
    let live: PersistedAuthState;
    try {
      const file = path.join(config.state_root, AUTH_DIRECTORY, AUTH_STATE_FILE);
      live = validatePersistedState(JSON.parse(await fs.readFile(file, "utf8")));
    } catch {
      throw new AuthStateUnavailableError();
    }
    state = live;
    for (const [actorId, session] of actorSignals) {
      if (!live.actors.some(record => record.actor_id === actorId && canAuthenticate(record) &&
          record.token_digest === session.digest) && authMode !== DISABLED_MODE) {
        actorSignals.delete(actorId);
        session.controller.abort();
      }
    }
    return live;
  }

  function canAuthenticate(actor: PersistedAuthActor): boolean {
    return !actor.disabled && (ownerActorId === undefined || actor.actor_id === ownerActorId);
  }

  function currentIdentity(actor: AuthActor, live: PersistedAuthState): PersistedAuthActor | undefined {
    return live.actors.find(record => record.actor_id === actor.actor_id && canAuthenticate(record) &&
      record.token_digest === credentials.get(actor));
  }

  function rememberCredential(actor: AuthActor, digest: string): AuthActor {
    Object.freeze(actor.permissions);
    Object.freeze(actor);
    credentials.set(actor, digest);
    return actor;
  }

  async function authenticate(request: AuthRequest): Promise<AuthActor | null> {
    if (authMode === DISABLED_MODE) {
      const actor = rememberCredential(buildDisabledModeActor(), "");
      emitAuditLog({
        category: "auth",
        action: "authenticate",
        outcome: "allow",
        actor_id: actor.actor_id,
        details: {
          auth_mode: authMode
        }
      });
      return actor;
    }

    const token = parseBearerToken(request);
    if (!token) {
      emitAuditLog({
        category: "auth",
        action: "authenticate",
        outcome: "deny",
        details: {
          reason: "missing_credentials"
        }
      });
      return null;
    }

    const tokenDigest = hashToken(token);
    const presented = Buffer.from(tokenDigest, "hex");
    const live = await readLiveState();
    const actor = live.actors.find((candidate) => {
      const digest = Buffer.from(candidate.token_digest, "hex");
      return canAuthenticate(candidate) && digest.length === presented.length
        && crypto.timingSafeEqual(digest, presented);
    });

    if (!actor) {
      emitAuditLog({
        category: "auth",
        action: "authenticate",
        outcome: "deny",
        details: {
          reason: "invalid_credentials"
        }
      });
      return null;
    }

    const authenticated = rememberCredential(toAuthActor(actor), actor.token_digest);
    emitAuditLog({
      category: "auth",
      action: "authenticate",
      outcome: "allow",
      actor_id: authenticated.actor_id
    });
    return authenticated;
  }

  async function findActor(actorId: string): Promise<AuthActor | null> {
    const normalized = typeof actorId === "string" ? actorId.trim() : "";
    if (!normalized) {
      return null;
    }

    const actor = (authMode === DISABLED_MODE ? state : await readLiveState()).actors.find(
      (candidate) => canAuthenticate(candidate) && candidate.actor_id === normalized
    );

    return actor ? toAuthActor(actor) : null;
  }

  async function evaluate(
    actor: AuthActor | null,
    access: AuthorizationRequest,
    inspect = false
  ): Promise<AuthorizationResult> {
    const live = authMode === DISABLED_MODE ? state : await readLiveState();
    const required = requiredPermissionsForAccess(live.policies, access);
    const current = actor && (inspect
      ? live.actors.find(record => record.actor_id === actor.actor_id && canAuthenticate(record))
      : currentIdentity(actor, live));

    if (!actor || (authMode !== DISABLED_MODE && !current)) {
      const deniedResult = {
        actor_id: null,
        resource: access.resource,
        action: access.action,
        allowed: false,
        required_permissions: required
      };
      emitAuditLog({
        category: "auth",
        action: "authorize",
        outcome: "deny",
        details: {
          resource: access.resource,
          action: access.action,
          required_permissions: required
        }
      });
      return deniedResult;
    }

    const actorPermissionSet = new Set(normalizePermissions(current?.permissions ?? actor.permissions));
    const allowed = (ownerActorId !== undefined && current?.actor_id === ownerActorId) ||
      required.some((permission) => hasPermission(actorPermissionSet, permission));

    const result = {
      actor_id: actor.actor_id,
      resource: access.resource,
      action: access.action,
      allowed,
      required_permissions: required
    };
    emitAuditLog({
      category: "auth",
      action: "authorize",
      outcome: allowed ? "allow" : "deny",
      actor_id: actor.actor_id,
      details: {
        resource: access.resource,
        action: access.action,
        required_permissions: required
      }
    });
    return result;
  }

  async function authorize(actor: AuthActor | null, access: AuthorizationRequest): Promise<AuthorizationResult> {
    return evaluate(actor && credentials.has(actor) ? actor : null, access);
  }

  async function inspectAuthorization(actorId: string, access: AuthorizationRequest): Promise<AuthorizationResult> {
    return evaluate(await findActor(actorId), access, true);
  }

  function buildActorHeaders(actor: AuthActor): AgentLoopActorHeaders {
    return {
      "X-Actor-ID": actor.actor_id,
      "X-Actor-Permissions": normalizePermissions(actor.permissions).join(",")
    };
  }

  function issueContext(actor: AuthActor, correlationId: string): AuthContext {
    if (!credentials.has(actor) || !correlationId.trim()) {
      throw new Error("Auth context requires an authenticated actor and correlation ID.");
    }
    const record = state.actors.find((candidate) => candidate.actor_id === actor.actor_id);
    const context: AuthContext = Object.freeze({
      actor: Object.freeze({
        id: actor.actor_id,
        type: actor.actor_id === owner ? "owner" : "service",
        display_name: actor.display_name ?? actor.actor_id,
        status: "active",
        created: record?.created_at ?? actor.authenticated_at
      }),
      authentication_id: crypto.randomUUID(),
      authenticated_at: actor.authenticated_at,
      expires_at: new Date(Date.now() + contextTtl).toISOString(),
      correlation_id: correlationId
    });
    issuedContexts.set(context, actor);
    return context;
  }

  function verifyContext(context: unknown): boolean {
    if (!context || typeof context !== "object") return false;
    const actor = issuedContexts.get(context as AuthContext);
    return !!actor && Date.parse((context as AuthContext).expires_at ?? "") > Date.now() &&
      (authMode === DISABLED_MODE || !!currentIdentity(actor, state));
  }

  async function authorizeContext(context: unknown, access: AuthorizationRequest): Promise<boolean> {
    if (!verifyContext(context)) return false;
    const actor = issuedContexts.get(context as AuthContext);
    return !!actor && (await authorize(actor, access)).allowed;
  }

  async function approvalPolicy(
    request: { action: string; target: string }, exact = false
  ): Promise<AuthApprovalRule["decision"] | undefined> {
    const live = await readLiveState();
    const rule = live.approval_rules?.find(item => item.action === request.action &&
      (item.target === request.target || (!exact && item.target.endsWith("*") &&
        request.target.startsWith(item.target.slice(0, -1)))));
    return rule?.decision;
  }

  async function decideApproval(request: { action: string; target: string }): Promise<boolean> {
    return await approvalPolicy(request) === "allow";
  }

  async function setToolApproval(
    tool: string, decision: AuthApprovalRule["decision"], requestingActor: AuthActor
  ): Promise<void> {
    if (!/^[A-Za-z0-9_-]{1,64}$/.test(tool) || !["allow", "deny", "prompt"].includes(decision)) {
      throw new Error("Invalid tool approval rule.");
    }
    const change = pendingChange.then(async () => {
      const live = await readLiveState();
      if (requestingActor.actor_id !== owner || !currentIdentity(requestingActor, live)) {
        throw new Error("Owner authentication required to set approval rules.");
      }
      const action = "tool.execute.write";
      const approvalRules = (live.approval_rules ?? []).filter(rule =>
        rule.action !== action || rule.target !== tool);
      approvalRules.unshift({ action, target: tool, decision });
      emitAuditLog({ category: "auth", action: "approval_rule_changed", outcome: "success",
        actor_id: requestingActor.actor_id, target: tool });
      await writeState(path.join(config.state_root, AUTH_DIRECTORY, AUTH_STATE_FILE), {
        ...live, updated_at: nowIso(), approval_rules: approvalRules
      });
    });
    pendingChange = change.then(() => undefined, () => undefined);
    return change;
  }

  function contextSignal(context: AuthContext): AbortSignal | undefined {
    const actor = issuedContexts.get(context);
    if (!actor) return undefined;
    const existing = contextSignals.get(context);
    if (existing) return existing;
    if (!verifyContext(context)) return AbortSignal.abort();
    const digest = credentials.get(actor)!;
    let session = actorSignals.get(actor.actor_id);
    if (!session || session.digest !== digest) {
      session?.controller.abort();
      session = { digest, controller: new AbortController() };
      actorSignals.set(actor.actor_id, session);
    }
    const lifetime = Date.parse(context.expires_at!) - Date.now();
    const signal = lifetime <= 0 ? AbortSignal.abort()
      : combineAbortSignals([session.controller.signal, AbortSignal.timeout(lifetime)]);
    contextSignals.set(context, signal);
    return signal;
  }

  async function revoke(actorId: string, requestingActor: AuthActor): Promise<boolean> {
    const change = pendingChange.then(async () => {
      const live = await readLiveState();
      if (requestingActor.actor_id !== owner || !currentIdentity(requestingActor, live)) {
        throw new Error("Owner authentication required to revoke an actor.");
      }
      const target = live.actors.find((record) => record.actor_id === actorId);
      if (!target || target.disabled) return false;

      const timestamp = nowIso();
      const updated = { ...live, updated_at: timestamp, actors: live.actors.map((record) =>
        record === target ? { ...record, disabled: true, updated_at: timestamp } : record) };
      await writeState(path.join(config.state_root, AUTH_DIRECTORY, AUTH_STATE_FILE), updated);
      try {
        emitAuditLog({ category: "identity", action: "revoked", actor_id: requestingActor.actor_id,
          outcome: "success", target: actorId });
      } finally {
        state = updated;
        const revoked = actorSignals.get(actorId);
        actorSignals.delete(actorId);
        revoked?.controller.abort();
      }
      return true;
    });
    pendingChange = change.then(() => undefined, () => undefined);
    return change;
  }

  function whoami(actor: AuthActor | null): AuthActor | null {
    if (!actor) {
      return null;
    }

    return {
      actor_id: actor.actor_id,
      display_name: actor.display_name,
      permissions: normalizePermissions(actor.permissions),
      metadata: sanitizeForExport(actor.metadata) as Record<string, unknown> | undefined,
      authenticated_at: actor.authenticated_at
    };
  }

  async function exportState(): Promise<AuthExportPayload> {
    const live = await readLiveState();
    const payload = {
      exported_at: nowIso(),
      auth_mode: authMode,
      schema_version: live.schema_version,
      initialized_at: live.initialized_at,
      updated_at: live.updated_at,
      actors: live.actors.map((record): AuthExportActor => ({
        ...toSanitizedExportActor(record),
        identity: { id: record.actor_id, type: record.actor_id === owner ? "owner" : "service",
          display_name: record.display_name ?? record.actor_id, status: record.disabled ? "revoked" : "active",
          created: record.created_at }
      })),
      policies: live.policies.map((policy) => ({
        resource: policy.resource,
        action: policy.action,
        required_permissions: [...policy.required_permissions]
      })),
      approval_rules: live.approval_rules ?? [],
      audit_records: await config.export_audit_records?.() ?? []
    };
    emitAuditLog({
      category: "auth",
      action: "export",
      outcome: "success"
    });
    return payload;
  }

  return {
    auth_mode: authMode,
    async assertAvailable() { await readLiveState(); },
    authenticate,
    findActor,
    authorize,
    inspectAuthorization,
    buildActorHeaders,
    issueContext,
    verifyContext,
    authorizeContext,
    decideApproval,
    approvalPolicy,
    setToolApproval,
    contextSignal,
    revoke,
    whoami,
    exportState
  };
}

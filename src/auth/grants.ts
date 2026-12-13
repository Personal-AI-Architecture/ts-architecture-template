import {
  createHash, createPrivateKey, createPublicKey, generateKeyPairSync, randomUUID,
  sign, verify
} from "node:crypto";
import { promises as fs } from "node:fs";
import { join } from "node:path";
import { emitAuditLog } from "../types/audit";
import { isExactJsonNumber, parseMemoryJson, stringifyMemoryJson } from "../types/json";
import type { ReviewedReadScope, RevokedReviewedIdentity } from "./portable";

interface ExternalIdentity {
  id: string;
  display_name: string;
  type: string;
  public_key: string;
}

interface SnapshotBinding {
  path: string;
  sha256: string;
}

interface SignedGrant {
  format: "paa-read-grant/1";
  id: string;
  issuer_key: string;
  identity: ExternalIdentity;
  resource: SnapshotBinding;
  action: "read";
  signature: string;
}

interface ReviewedGrant {
  format: "paa-reviewed-read-grant/1";
  identity: ExternalIdentity;
  resource: { path: string };
  reviewed_revision: string;
  scope: ReviewedReadScope;
  action: "read";
}

type ReadGrant = SignedGrant | ReviewedGrant;
type VerifyExactRead = (identity: unknown, policy: unknown) => Promise<ReviewedReadScope>;

interface StoredGrant {
  envelope: SignedGrant;
  active: boolean;
  recorded_at?: string;
}

interface PendingGrant {
  envelope: unknown;
  reason: string;
}

interface GrantState {
  version: 1;
  signing_key: string;
  grants: StoredGrant[];
  pending: PendingGrant[];
  removed_keys: string[];
  reviewed_grants?: ReviewedGrant[];
  removed_actor_ids?: string[];
  revoked_reviewed_identities?: RevokedReviewedIdentity[];
}

interface Challenge {
  id: string;
  purpose: "activate" | "read";
  grant: ReadGrant;
  message: string;
  expires: number;
  verifyReview?: VerifyExactRead;
}

export class GrantError extends Error {
  constructor(readonly status_code: number, readonly error_code: string, message: string) {
    super(message);
  }
}

function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
  if (isExactJsonNumber(value)) return stringifyMemoryJson(value);
  if (value && typeof value === "object") {
    const entries = Object.entries(value).filter(([, entry]) => entry !== undefined);
    entries.sort(([left], [right]) => left < right ? -1 : left === right ? 0 : 1);
    return `{${entries.map(([key, entry]) => `${JSON.stringify(key)}:${canonical(entry)}`).join(",")}}`;
  }
  return JSON.stringify(value) ?? "null";
}

function digest(value: string | Buffer): string {
  return createHash("sha256").update(value).digest("hex");
}

function decodeKey(value: string) {
  if (typeof value !== "string" || !/^[A-Za-z0-9_-]{59}$/.test(value)) {
    throw new Error("Expected an Ed25519 public key.");
  }
  const key = createPublicKey({ key: Buffer.from(value, "base64url"), format: "der", type: "spki" });
  if (key.asymmetricKeyType !== "ed25519" || key.export({ format: "der", type: "spki" }).toString("base64url") !== value) {
    throw new Error("Expected a canonical Ed25519 public key.");
  }
  return key;
}

function validSignature(value: unknown): value is string {
  return typeof value === "string" && /^[A-Za-z0-9_-]{86}$/.test(value);
}

function recordWithKeys(value: unknown, keys: string[]): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value) &&
    Object.keys(value).length === keys.length && keys.every((key) => Object.prototype.hasOwnProperty.call(value, key));
}

function safeText(value: unknown): value is string {
  return typeof value === "string" && !!value.trim() && value.length <= 512 && !/[\u0000-\u001f\u007f]/u.test(value);
}

function supportedIdentityKind(value: unknown): boolean {
  return typeof value === "string" && /^(external_agent|background_agent|system_agent|service|economic|federated)(:[a-z0-9-]{1,64})?$/.test(value);
}

function parseIdentity(value: unknown): ExternalIdentity {
  if (!recordWithKeys(value, ["id", "display_name", "type", "public_key"]) ||
      !safeText(value.id) || value.id === "local-owner" || !safeText(value.display_name) ||
      !supportedIdentityKind(value.type) || typeof value.public_key !== "string") {
    throw new Error("Unsupported external identity.");
  }
  decodeKey(value.public_key);
  return value as unknown as ExternalIdentity;
}

function parseGrant(value: unknown): SignedGrant {
  if (!recordWithKeys(value, ["format", "id", "issuer_key", "identity", "resource", "action", "signature"]) ||
      value.format !== "paa-read-grant/1" || value.action !== "read" ||
      typeof value.id !== "string" || !/^[0-9a-f-]{36}$/.test(value.id) ||
      typeof value.issuer_key !== "string" || !validSignature(value.signature) ||
      !recordWithKeys(value.resource, ["path", "sha256"]) || !safeText(value.resource.path) ||
      typeof value.resource.sha256 !== "string" || !/^[0-9a-f]{64}$/.test(value.resource.sha256)) {
    throw new Error("Unsupported or invalid grant. Only one exact Memory revision may be shared.");
  }
  parseIdentity(value.identity);
  const { signature, ...payload } = value;
  if (!verify(null, Buffer.from(canonical(payload)), decodeKey(value.issuer_key), Buffer.from(signature, "base64url"))) {
    throw new Error("The source grant signature does not verify.");
  }
  return value as unknown as SignedGrant;
}

function grantId(grant: ReadGrant): string {
  if (grant.format === "paa-read-grant/1") return digest(canonical(grant));
  const { reviewed_revision: _revision, ...scope } = grant;
  return digest(canonical(scope));
}

async function loadState(file: string): Promise<GrantState> {
  const state = parseMemoryJson(await fs.readFile(file, "utf8")) as GrantState;
  if (state.version !== 1 || typeof state.signing_key !== "string" || !Array.isArray(state.grants) ||
      !Array.isArray(state.pending) || !Array.isArray(state.removed_keys) ||
      (state.reviewed_grants !== undefined && !Array.isArray(state.reviewed_grants)) ||
      (state.removed_actor_ids !== undefined && !Array.isArray(state.removed_actor_ids)) ||
      (state.revoked_reviewed_identities !== undefined && !Array.isArray(state.revoked_reviewed_identities))) {
    throw new Error("Invalid portable grant state.");
  }
  for (const grant of state.grants) {
    parseGrant(grant.envelope);
    if (typeof grant.active !== "boolean" ||
        (grant.recorded_at !== undefined && !Number.isFinite(Date.parse(grant.recorded_at)))) {
      throw new Error("Invalid grant status.");
    }
  }
  for (const grant of state.reviewed_grants ?? []) {
    if (grant.format !== "paa-reviewed-read-grant/1" || grant.action !== "read" ||
        !safeText(grant.reviewed_revision) || grant.resource?.path !== grant.scope?.path ||
        grant.identity?.id !== grant.scope?.identity?.id || !safeText(grant.resource?.path)) {
      throw new Error("Invalid reviewed read grant.");
    }
    parseIdentity(grant.identity);
  }
  return state;
}

function allGrants(state: GrantState): ReadGrant[] {
  return [...state.grants.map(({ envelope }) => envelope), ...state.reviewed_grants ?? []];
}

function activeGrant(state: GrantState, id: unknown, path: unknown): ReadGrant | undefined {
  if (typeof id !== "string") return undefined;
  return [...state.grants.filter(({ active }) => active).map(({ envelope }) => envelope), ...state.reviewed_grants ?? []]
    .find(grant => grant.resource.path === path && grantId(grant) === id);
}

function wasRemoved(state: GrantState, identity: ExternalIdentity): boolean {
  return state.removed_keys.includes(identity.public_key) || Boolean(state.removed_actor_ids?.includes(identity.id));
}

function identityConflicts(state: GrantState, identity: ExternalIdentity, format: ReadGrant["format"]): boolean {
  return allGrants(state).some(grant => grant.identity.id === identity.id &&
    (grant.identity.public_key !== identity.public_key || grant.format !== format ||
      grant.identity.display_name !== identity.display_name || grant.identity.type !== identity.type));
}

async function saveState(file: string, state: GrantState): Promise<void> {
  const temporary = `${file}.${randomUUID()}.tmp`;
  try {
    await fs.writeFile(temporary, canonical(state) + "\n", { flag: "wx", mode: 0o600 });
    await fs.rename(temporary, file);
  } finally {
    await fs.rm(temporary, { force: true });
  }
}

export async function createGrantAuthority<TRecord extends { key: string }>(
  authRoot: string,
  readRecord: (path: string) => Promise<TRecord | null>,
  isLocalIdentity?: (id: string) => Promise<boolean>
) {
  const directory = join(authRoot, "auth");
  const file = join(directory, "portable-grants.json");
  await fs.mkdir(directory, { recursive: true, mode: 0o700 });
  try {
    await loadState(file);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    const key = generateKeyPairSync("ed25519").privateKey.export({ type: "pkcs8", format: "pem" });
    try {
      await fs.writeFile(file, canonical({ version: 1, signing_key: key, grants: [], pending: [], removed_keys: [] }),
        { flag: "wx", mode: 0o600 });
    } catch (created) {
      if ((created as NodeJS.ErrnoException).code !== "EEXIST") throw created;
    }
  }
  const privateKey = createPrivateKey((await loadState(file)).signing_key);
  const issuerKey = createPublicKey(privateKey).export({ format: "der", type: "spki" }).toString("base64url");
  const fingerprint = digest(Buffer.from(issuerKey, "base64url"));
  const challenges = new Map<string, Challenge>();
  let queue = Promise.resolve();

  async function readGrantState(): Promise<GrantState> {
    try { return await loadState(file); }
    catch { throw new GrantError(503, "auth_unavailable", "The portable grant authority is unavailable."); }
  }

  function exclusive<T>(work: () => Promise<T>): Promise<T> {
    const next = queue.then(work);
    queue = next.then(() => undefined, () => undefined);
    return next;
  }

  async function matchResource(grant: ReadGrant, forActivation = false): Promise<TRecord | null> {
    const record = await readRecord(grant.resource.path);
    if (record?.key !== grant.resource.path) return null;
    if (grant.format === "paa-read-grant/1") return digest(canonical(record)) === grant.resource.sha256 ? record : null;
    return !forActivation || ("revision" in record && record.revision === grant.reviewed_revision) ? record : null;
  }

  function issueChallenge(purpose: Challenge["purpose"], grant: ReadGrant, verifyReview?: VerifyExactRead) {
    const now = Date.now();
    for (const [id, challenge] of challenges) {
      if (challenge.expires <= now) challenges.delete(id);
    }
    if (challenges.size >= 256) throw new GrantError(429, "challenge_limit", "Too many pending grant challenges.");
    const id = randomUUID();
    const expires = now + 5 * 60 * 1000;
    const message = canonical({ format: "paa-read-grant-challenge/1", audience: fingerprint, purpose,
      grant_id: grantId(grant), path: grant.resource.path, id, expires,
      ...(grant.format === "paa-reviewed-read-grant/1" && purpose === "activate"
        ? { reviewed_revision: grant.reviewed_revision } : {}) });
    challenges.set(id, { id, purpose, grant, message, expires, verifyReview });
    return { challenge_id: id, message, expires_at: new Date(expires).toISOString() };
  }

  function consumeChallenge(purpose: Challenge["purpose"], id: unknown, signature: unknown): Challenge {
    const challenge = typeof id === "string" ? challenges.get(id) : undefined;
    if (!challenge || challenge.purpose !== purpose || challenge.expires <= Date.now() ||
        !validSignature(signature) || !verify(null, Buffer.from(challenge.message), decodeKey(challenge.grant.identity.public_key),
          Buffer.from(signature, "base64url"))) {
      throw new GrantError(403, "identity_not_verified", "The external agent did not prove possession of the granted identity key.");
    }
    challenges.delete(challenge.id);
    return challenge;
  }

  return {
    async issue(identityInput: unknown, path: unknown): Promise<SignedGrant> {
      let identity: ExternalIdentity;
      try { identity = parseIdentity(identityInput); }
      catch { throw new GrantError(400, "invalid_identity", "Provide a supported non-human identity with its Ed25519 public key."); }
      if (!safeText(path)) throw new GrantError(400, "invalid_resource", "An exact Memory path is required.");
      return exclusive(async () => {
        const state = await readGrantState();
        const record = await readRecord(path);
        if (!record || record.key !== path) throw new GrantError(404, "resource_not_found", "The Memory record does not exist.");
        if (wasRemoved(state, identity)) {
          throw new GrantError(409, "identity_removed", "This identity was removed from the instance.");
        }
        if (identityConflicts(state, identity, "paa-read-grant/1") || await isLocalIdentity?.(identity.id)) {
          throw new GrantError(409, "identity_conflict", "This identity ID belongs to another key.");
        }
        const payload = { format: "paa-read-grant/1", id: randomUUID(), issuer_key: issuerKey, identity,
          resource: { path, sha256: digest(canonical(record)) }, action: "read" } as const;
        const envelope = { ...payload, signature: sign(null, Buffer.from(canonical(payload)), privateKey).toString("base64url") };
        emitAuditLog({ category: "auth", action: "grant_issued", outcome: "success", target: path });
        state.grants.push({ envelope, active: false, recorded_at: new Date().toISOString() });
        await saveState(file, state);
        return envelope;
      });
    },

    async prepare(envelope: unknown, trustedFingerprint: unknown) {
      return exclusive(async () => {
        const state = await readGrantState();
        let grant: SignedGrant;
        try {
          grant = parseGrant(envelope);
          if (digest(Buffer.from(grant.issuer_key, "base64url")) !== trustedFingerprint) {
            throw new Error("The source issuer does not match the trusted fingerprint.");
          }
          if (wasRemoved(state, grant.identity)) throw new Error("This identity was removed from the instance.");
          if (identityConflicts(state, grant.identity, grant.format) || await isLocalIdentity?.(grant.identity.id)) {
            throw new Error("This identity ID belongs to another key.");
          }
          if (!await matchResource(grant)) throw new Error("The original Memory revision could not be verified.");
        } catch (error) {
          const reason = error instanceof Error ? error.message : "Grant verification failed.";
          const fingerprint = digest(canonical(envelope));
          const pending = state.pending.find((entry) => digest(canonical(entry.envelope)) === fingerprint);
          if (pending) pending.reason = reason;
          else state.pending.push({ envelope, reason });
          await saveState(file, state);
          return { active: false, reason };
        }
        return { active: false, ...issueChallenge("activate", grant) };
      });
    },

    async prepareReviewed(identity: unknown, policy: unknown, publicKey: unknown, sourceRevision: unknown,
      confirmation: unknown, verifyReview: VerifyExactRead) {
      const scope = await verifyReview(identity, policy);
      if (confirmation !== scope.identity.id || !safeText(sourceRevision)) {
        throw new GrantError(400, "review_required", "Confirm the independently verified identity and source Memory revision.");
      }
      let recipient: ExternalIdentity;
      try {
        const { id, display_name, type } = scope.identity;
        recipient = parseIdentity({ id, display_name, type, public_key: publicKey });
      } catch {
        throw new GrantError(400, "invalid_identity", "Provide the independently verified non-human actor's new Ed25519 public key.");
      }
      const grant: ReviewedGrant = { format: "paa-reviewed-read-grant/1", identity: recipient,
        resource: { path: scope.path }, scope, reviewed_revision: sourceRevision, action: "read" };
      return exclusive(async () => {
        const state = await readGrantState();
        if (wasRemoved(state, recipient) || identityConflicts(state, recipient, grant.format) ||
            await isLocalIdentity?.(recipient.id) || !await matchResource(grant, true)) {
          throw new GrantError(409, "grant_scope_unverified", "The reviewed identity conflicts or the imported revision cannot be verified.");
        }
        emitAuditLog({ category: "auth", action: "import_identity_and_scope_reviewed", outcome: "success",
          target: String(scope.policy.resource) });
        return { active: false, ...issueChallenge("activate", grant, verifyReview) };
      });
    },

    async activate(id: unknown, signature: unknown) {
      return exclusive(async () => {
        const state = await readGrantState();
        const { grant, verifyReview } = consumeChallenge("activate", id, signature);
        if (wasRemoved(state, grant.identity) || identityConflicts(state, grant.identity, grant.format) ||
            await isLocalIdentity?.(grant.identity.id) || !await matchResource(grant, true)) {
          throw new GrantError(409, "grant_scope_unverified", "The original grant is no longer eligible for activation.");
        }
        const idForGrant = grantId(grant);
        let action = "grant_activated";
        if (grant.format === "paa-reviewed-read-grant/1") {
          if (!verifyReview) throw new GrantError(409, "grant_scope_unverified", "The original staged records were not verified.");
          await verifyReview(grant.scope.identity, grant.scope.policy);
          const reviewed = state.reviewed_grants ?? [];
          if (!reviewed.some(candidate => grantId(candidate) === idForGrant)) reviewed.push(grant);
          state.reviewed_grants = reviewed;
          action = "import_grant_activated";
        } else {
          const existing = state.grants.find(({ envelope }) => grantId(envelope) === idForGrant);
          if (existing) existing.active = true;
          else state.grants.push({ envelope: grant, active: true, recorded_at: new Date().toISOString() });
          state.pending = state.pending.filter(({ envelope }) => digest(canonical(envelope)) !== idForGrant);
        }
        await saveState(file, state);
        emitAuditLog({ category: "auth", action, outcome: "success", target: grant.resource.path });
        return { grant_id: idForGrant, active: true };
      });
    },

    async challenge(id: unknown, path: unknown) {
      const state = await readGrantState();
      const grant = activeGrant(state, id, path);
      if (!grant || wasRemoved(state, grant.identity)) {
        throw new GrantError(403, "grant_denied", "There is no active grant for this resource.");
      }
      return issueChallenge("read", grant);
    },

    async read(id: unknown, signature: unknown, path: unknown) {
      return exclusive(async () => {
        const state = await readGrantState();
        const { grant } = consumeChallenge("read", id, signature);
        if (path !== grant.resource.path || wasRemoved(state, grant.identity) || !activeGrant(state, grantId(grant), path)) {
          throw new GrantError(403, "grant_denied", "There is no active grant for this resource.");
        }
        const record = await matchResource(grant);
        if (!record) throw new GrantError(403, "grant_denied", "The granted Memory revision is unavailable.");
        emitAuditLog({ category: "auth", action: "shared_read", outcome: "allow", target: grant.resource.path,
          actor_id: grant.identity.id });
        return record;
      });
    },

    async remove(id: unknown) {
      return exclusive(async () => {
        const state = await readGrantState();
        const removed = allGrants(state).find(grant => grantId(grant) === id);
        if (!removed) return false;
        const key = removed.identity.public_key;
        const removedGrants = allGrants(state).filter(grant => grant.identity.public_key === key);
        state.removed_keys.push(key);
        state.removed_actor_ids = [...new Set([...(state.removed_actor_ids ?? []), ...removedGrants.map(grant => grant.identity.id)])];
        const revoked = new Map((state.revoked_reviewed_identities ?? []).map(identity => [identity.id, identity]));
        for (const grant of removedGrants) {
          if (grant.format === "paa-reviewed-read-grant/1") {
            revoked.set(grant.identity.id, { ...grant.scope.identity, status: "revoked" });
          }
        }
        state.revoked_reviewed_identities = [...revoked.values()];
        state.grants = state.grants.filter(({ envelope }) => envelope.identity.public_key !== key);
        state.reviewed_grants = (state.reviewed_grants ?? []).filter(grant => grant.identity.public_key !== key);
        state.pending = state.pending.filter(({ envelope }) => {
          try { return parseGrant(envelope).identity.public_key !== key; }
          catch { return true; }
        });
        for (const [challengeId, challenge] of challenges) {
          if (challenge.grant.identity.public_key === key) challenges.delete(challengeId);
        }
        emitAuditLog({ category: "auth", action: "external_identity_removed", outcome: "success" });
        await saveState(file, state);
        return true;
      });
    },

    async export() {
      const state = await readGrantState();
      return { issuer_fingerprint: fingerprint, grants: state.grants.map(({ envelope, active, recorded_at }) => ({
        id: grantId(envelope), active, envelope, recorded_at
      })), reviewed_grants: (state.reviewed_grants ?? []).map(({ scope }) => scope), pending: state.pending,
        removed_actor_ids: state.removed_actor_ids ?? [], revoked_reviewed_identities: state.revoked_reviewed_identities ?? [] };
    }
  };
}

import {
  createHash, createPrivateKey, createPublicKey, generateKeyPairSync, randomUUID,
  sign, verify
} from "node:crypto";
import { promises as fs } from "node:fs";
import { join } from "node:path";
import { emitAuditLog } from "../types/audit";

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

interface StoredGrant {
  envelope: SignedGrant;
  active: boolean;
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
}

interface Challenge {
  id: string;
  purpose: "activate" | "read";
  grant: SignedGrant;
  message: string;
  expires: number;
}

export class GrantError extends Error {
  constructor(readonly status_code: number, readonly error_code: string, message: string) {
    super(message);
  }
}

function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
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

function grantId(grant: SignedGrant): string {
  return digest(canonical(grant));
}

async function loadState(file: string): Promise<GrantState> {
  const state = JSON.parse(await fs.readFile(file, "utf8")) as GrantState;
  if (state.version !== 1 || typeof state.signing_key !== "string" || !Array.isArray(state.grants) ||
      !Array.isArray(state.pending) || !Array.isArray(state.removed_keys)) {
    throw new Error("Invalid portable grant state.");
  }
  for (const grant of state.grants) {
    parseGrant(grant.envelope);
    if (typeof grant.active !== "boolean") throw new Error("Invalid grant status.");
  }
  return state;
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
  readRecord: (path: string) => Promise<TRecord | null>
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

  function exclusive<T>(work: () => Promise<T>): Promise<T> {
    const next = queue.then(work);
    queue = next.then(() => undefined, () => undefined);
    return next;
  }

  async function matchResource(grant: SignedGrant): Promise<TRecord | null> {
    const record = await readRecord(grant.resource.path);
    return record?.key === grant.resource.path && digest(canonical(record)) === grant.resource.sha256 ? record : null;
  }

  function issueChallenge(purpose: Challenge["purpose"], grant: SignedGrant) {
    const now = Date.now();
    for (const [id, challenge] of challenges) {
      if (challenge.expires <= now) challenges.delete(id);
    }
    if (challenges.size >= 256) throw new GrantError(429, "challenge_limit", "Too many pending grant challenges.");
    const id = randomUUID();
    const expires = now + 5 * 60 * 1000;
    const message = canonical({ format: "paa-read-grant-challenge/1", audience: fingerprint, purpose,
      grant_id: grantId(grant), path: grant.resource.path, id, expires });
    challenges.set(id, { id, purpose, grant, message, expires });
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
        const state = await loadState(file);
        const record = await readRecord(path);
        if (!record || record.key !== path) throw new GrantError(404, "resource_not_found", "The Memory record does not exist.");
        if (state.removed_keys.includes(identity.public_key)) {
          throw new GrantError(409, "identity_removed", "This identity was removed from the instance.");
        }
        if (state.grants.some(({ envelope }) => envelope.identity.id === identity.id &&
          envelope.identity.public_key !== identity.public_key)) {
          throw new GrantError(409, "identity_conflict", "This identity ID belongs to another key.");
        }
        const payload = { format: "paa-read-grant/1", id: randomUUID(), issuer_key: issuerKey, identity,
          resource: { path, sha256: digest(canonical(record)) }, action: "read" } as const;
        const envelope = { ...payload, signature: sign(null, Buffer.from(canonical(payload)), privateKey).toString("base64url") };
        emitAuditLog({ category: "auth", action: "grant_issued", outcome: "success", target: path });
        state.grants.push({ envelope, active: false });
        await saveState(file, state);
        return envelope;
      });
    },

    async prepare(envelope: unknown, trustedFingerprint: unknown) {
      return exclusive(async () => {
        const state = await loadState(file);
        let grant: SignedGrant;
        try {
          grant = parseGrant(envelope);
          if (digest(Buffer.from(grant.issuer_key, "base64url")) !== trustedFingerprint) {
            throw new Error("The source issuer does not match the trusted fingerprint.");
          }
          if (state.removed_keys.includes(grant.identity.public_key)) throw new Error("This identity was removed from the instance.");
          if (state.grants.some(({ envelope }) => envelope.identity.id === grant.identity.id &&
            envelope.identity.public_key !== grant.identity.public_key)) {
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

    async activate(id: unknown, signature: unknown) {
      return exclusive(async () => {
        const { grant } = consumeChallenge("activate", id, signature);
        const state = await loadState(file);
        if (state.removed_keys.includes(grant.identity.public_key) ||
            state.grants.some(({ envelope }) => envelope.identity.id === grant.identity.id &&
              envelope.identity.public_key !== grant.identity.public_key) || !await matchResource(grant)) {
          throw new GrantError(409, "grant_scope_unverified", "The original grant is no longer eligible for activation.");
        }
        const idForGrant = grantId(grant);
        const existing = state.grants.find(({ envelope }) => grantId(envelope) === idForGrant);
        if (existing) existing.active = true;
        else state.grants.push({ envelope: grant, active: true });
        state.pending = state.pending.filter(({ envelope }) => digest(canonical(envelope)) !== idForGrant);
        emitAuditLog({ category: "auth", action: "grant_activated", outcome: "success", target: grant.resource.path });
        await saveState(file, state);
        return { grant_id: idForGrant, active: true };
      });
    },

    async challenge(id: unknown, path: unknown) {
      const state = await loadState(file);
      const entry = typeof id === "string" ? state.grants.find(({ envelope, active }) =>
        active && envelope.resource.path === path && grantId(envelope) === id) : undefined;
      if (!entry || state.removed_keys.includes(entry.envelope.identity.public_key)) {
        throw new GrantError(403, "grant_denied", "There is no active grant for this resource.");
      }
      return issueChallenge("read", entry.envelope);
    },

    async read(id: unknown, signature: unknown, path: unknown) {
      return exclusive(async () => {
        const { grant } = consumeChallenge("read", id, signature);
        const state = await loadState(file);
        if (path !== grant.resource.path || state.removed_keys.includes(grant.identity.public_key) ||
            !state.grants.some(({ envelope, active }) => active && grantId(envelope) === grantId(grant))) {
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
        const state = await loadState(file);
        const key = state.grants.find(({ envelope }) => grantId(envelope) === id)?.envelope.identity.public_key;
        if (!key) return false;
        state.removed_keys.push(key);
        state.grants = state.grants.filter(({ envelope }) => envelope.identity.public_key !== key);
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
      const state = await loadState(file);
      return { issuer_fingerprint: fingerprint, grants: state.grants.map(({ envelope, active }) => ({
        id: grantId(envelope), active, envelope
      })), pending: state.pending };
    }
  };
}

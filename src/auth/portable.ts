import { randomUUID } from "node:crypto";
import { promises as fs } from "node:fs";
import { join } from "node:path";
import { emitAuditLog } from "../types/audit";
import { isExactJsonNumber, parseMemoryJson, stringifyMemoryJson } from "../types/json";
import type { AuthExportPayload } from "./provider";

const fields = {
  identities: ["id", "type", "display_name", "status", "created"],
  policies: ["id", "subject", "resource", "action", "effect", "conditions", "created", "created_by"],
  audit: ["id", "occurred_at", "event", "actor_id", "action", "result", "correlation_id", "resource", "reason", "details"],
  configuration: ["owner_actor", "approval_default", "approval_rules", "owner_timezone"],
  approval_decisions: ["request_id", "actor_id", "decided_by", "decision", "reason", "decided_at", "correlation_id"]
};

type RecordFamily = keyof typeof fields;
type PortableRecord = Record<string, unknown>;
type DormantRecords = Record<RecordFamily, PortableRecord[]>;

export interface ReviewedReadScope {
  identity: { id: string; type: string; display_name: string; status: "active"; created: string };
  policy: PortableRecord;
  path: string;
}

export type RevokedReviewedIdentity = Omit<ReviewedReadScope["identity"], "status"> & { status: "revoked" };

interface GrantExport {
  grants: {
    id: string;
    active: boolean;
    recorded_at?: string;
    envelope: {
      identity: { id: string; display_name: string; type: string };
      resource: { path: string; sha256: string };
    };
  }[];
  reviewed_grants?: ReviewedReadScope[];
  removed_actor_ids?: string[];
  revoked_reviewed_identities?: RevokedReviewedIdentity[];
}

class PortableArchiveError extends Error {
  constructor(readonly status_code: number, readonly error_code: string, message: string) {
    super(message);
  }
}

function invalidArchive(): PortableArchiveError {
  return new PortableArchiveError(400, "invalid_auth_archive", "Supply a portable Auth archive without credentials.");
}

function storageUnavailable(): PortableArchiveError {
  return new PortableArchiveError(503, "auth_unavailable", "Portable Auth records are unavailable.");
}

function isRecord(value: unknown): value is PortableRecord {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function containsCredential(value: unknown): boolean {
  if (Array.isArray(value)) return value.some(containsCredential);
  if (!isRecord(value)) return false;
  return Object.entries(value).some(([key, child]) => {
    const normalized = key.toLowerCase().replace(/[\s_-]/g, "");
    return /^(?:credential(?:s|fingerprints?)?|password|apikey|(?:access|refresh)?token|authorization|secret|clientsecret|privatekey|signingkey)$/.test(normalized) ||
      containsCredential(child);
  });
}

function sortKeys(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sortKeys);
  if (!isRecord(value) || isExactJsonNumber(value)) return value;
  return Object.fromEntries(Object.keys(value).sort().map(key => [key, sortKeys(value[key])]));
}

function emptyRecords(): DormantRecords {
  return { identities: [], policies: [], audit: [], configuration: [], approval_decisions: [] };
}

function mergeRecords(destination: DormantRecords, input: unknown): void {
  if (!isRecord(input)) throw invalidArchive();
  for (const [family, supplied] of Object.entries(input)) {
    if (!Object.prototype.hasOwnProperty.call(fields, family)) throw invalidArchive();
    const kind = family as RecordFamily;
    const records = kind === "configuration" && isRecord(supplied) ? [supplied] : supplied;
    if (!Array.isArray(records)) throw invalidArchive();
    const known = new Set(destination[kind].map(row => stringifyMemoryJson(sortKeys(row))));
    for (const row of records) {
      if (!isRecord(row) || Object.keys(row).some(key => !fields[kind].includes(key)) || containsCredential(row)) {
        throw invalidArchive();
      }
      const sorted = sortKeys(row) as PortableRecord;
      const encoded = stringifyMemoryJson(sorted);
      if (known.has(encoded)) continue;
      known.add(encoded);
      destination[kind].push(sorted);
    }
  }
}

function uniqueStaged(rows: PortableRecord[], record: PortableRecord): boolean {
  const matching = rows.filter(candidate => candidate.id === record.id);
  return matching.length === 1 && stringifyMemoryJson(sortKeys(matching[0])) === stringifyMemoryJson(sortKeys(record));
}

function competingRule(policy: PortableRecord, identity: ReviewedReadScope["identity"], resource: string): boolean {
  if (!["*", identity.id, `type:${identity.type}`].includes(String(policy.subject)) ||
      !["*", "read"].includes(String(policy.action)) || typeof policy.resource !== "string") return false;
  const applies = policy.resource === "*" || policy.resource === "memory:*" || policy.resource === resource ||
    (policy.resource.endsWith("/*") && (policy.resource.slice(0, -2) === resource || resource.startsWith(policy.resource.slice(0, -1))));
  return applies && (policy.effect === "deny" ||
    (policy.conditions !== undefined && (!isRecord(policy.conditions) || Object.keys(policy.conditions).length !== 0)));
}

function parseScope(identity: unknown, policy: unknown): ReviewedReadScope {
  if (!isRecord(identity) || typeof identity.id !== "string" || !/^[A-Za-z0-9_.-]{1,128}$/.test(identity.id) ||
      typeof identity.type !== "string" || typeof identity.display_name !== "string" || !identity.display_name.trim() ||
      identity.status !== "active" || typeof identity.created !== "string" || !Number.isFinite(Date.parse(identity.created)) ||
      !isRecord(policy) || typeof policy.id !== "string" || !policy.id || policy.subject !== identity.id ||
      typeof policy.resource !== "string" || !policy.resource.startsWith("memory:/") || policy.action !== "read" ||
      policy.effect !== "allow" || (policy.conditions !== undefined &&
        (!isRecord(policy.conditions) || Object.keys(policy.conditions).length !== 0))) {
    throw new PortableArchiveError(403, "grant_scope_unverified", "Only a staged exact, unconditional Memory read can be reviewed.");
  }
  const path = policy.resource.slice("memory:/".length);
  if (path.length > 512 || path.split("/").some(segment => !/^[A-Za-z0-9_.-]+$/.test(segment) || segment === "." || segment === "..")) {
    throw new PortableArchiveError(403, "grant_scope_unverified", "The portable resource does not map to one exact Memory path.");
  }
  return { identity: identity as ReviewedReadScope["identity"], policy, path };
}

/** Imported records are inspectable history. Only Auth's independent live grant verification can confer authority. */
export function createPortableAuthArchive(stateRoot: string) {
  const directory = join(stateRoot, "auth");
  const filename = join(directory, "portable-imports.json");
  const decisionDirectory = join(directory, "approval-decisions");
  let pending = Promise.resolve();

  async function readDormant(): Promise<DormantRecords> {
    const records = emptyRecords();
    try {
      mergeRecords(records, parseMemoryJson(await fs.readFile(filename, "utf8")));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw storageUnavailable();
    }
    return records;
  }

  async function decisions(): Promise<PortableRecord[]> {
    let filenames: string[];
    try {
      filenames = await fs.readdir(decisionDirectory);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
      throw storageUnavailable();
    }
    try {
      return await Promise.all(filenames.filter(name => /^[0-9a-f-]{36}\.json$/.test(name)).sort()
        .map(async name => JSON.parse(await fs.readFile(join(decisionDirectory, name), "utf8"))));
    } catch {
      throw storageUnavailable();
    }
  }

  return {
    async export(local: AuthExportPayload, portableGrants: GrantExport) {
      const identities = (local.actors ?? []).flatMap(actor => actor.identity ? [actor.identity] : []);
      const owner = identities.find(identity => identity.type === "owner");
      const policies: PortableRecord[] = owner && local.actors.find(actor => actor.actor_id === owner.id)?.permissions.includes("*")
        ? [{ id: "owner_default", subject: owner.id, resource: "*", action: "*", effect: "allow" }] : [];
      const activeActors = new Set(portableGrants.grants.filter(grant => grant.active).map(grant => grant.envelope.identity.id));
      const exportedActors = new Set(identities.map(identity => identity.id));
      for (const { id, active, envelope, recorded_at } of portableGrants.grants) {
        const { identity, resource } = envelope;
        if (!exportedActors.has(identity.id)) {
          exportedActors.add(identity.id);
          const status = activeActors.has(identity.id) ? "active" : "suspended";
          identities.push({ id: identity.id, display_name: identity.display_name, type: identity.type,
            status, created: recorded_at ?? local.initialized_at });
        }
        if (active) {
          // A signed snapshot grant never covers later revisions at the same path.
          policies.push({ id, subject: identity.id,
            resource: `memory-revision:${encodeURIComponent(resource.path)}@sha256:${resource.sha256}`,
            action: "read", effect: "allow" });
        }
      }
      for (const grant of portableGrants.reviewed_grants ?? []) {
        if (!exportedActors.has(grant.identity.id)) {
          identities.push(grant.identity);
          exportedActors.add(grant.identity.id);
        }
        policies.push(grant.policy);
      }
      const removed = new Set(portableGrants.removed_actor_ids ?? []);
      const dormant = await readDormant();
      const revoked = new Map((portableGrants.revoked_reviewed_identities ?? []).map(identity => [identity.id, identity]));
      // Older stores recorded the revoked ID but omitted the portable identity. Keep
      // its archival fields when the original record is still present.
      for (const identity of dormant.identities) {
        const { id, type, display_name, created } = identity;
        if (typeof id === "string" && removed.has(id) && !revoked.has(id) && typeof type === "string" &&
            typeof display_name === "string" && typeof created === "string") {
          revoked.set(id, { id, type, display_name, created, status: "revoked" });
        }
      }
      for (const [id, identity] of revoked) {
        if (!exportedActors.has(id)) identities.push(identity);
      }
      dormant.identities = dormant.identities.filter(row => typeof row.id !== "string" || !removed.has(row.id));
      dormant.policies = dormant.policies.filter(row => typeof row.subject !== "string" || !removed.has(row.subject));
      return {
        identities,
        policies,
        audit: local.audit_records ?? [],
        configuration: { owner_actor: owner?.id ?? "local-owner", owner_timezone: "UTC", approval_default: false,
          approval_rules: local.approval_rules ?? [] },
        approval_decisions: await decisions(),
        unverified_imports: dormant
      };
    },

    async stage(value: unknown) {
      if (!isRecord(value)) throw invalidArchive();
      const { unverified_imports, ...source } = value;
      const verifiedShape = emptyRecords();
      mergeRecords(verifiedShape, source);
      if (unverified_imports !== undefined) mergeRecords(verifiedShape, unverified_imports);
      const change = pending.then(async () => {
        const records = await readDormant();
        mergeRecords(records, verifiedShape);
        const temporary = `${filename}.${randomUUID()}.tmp`;
        emitAuditLog({ category: "auth", action: "import_authorized", outcome: "allow", target: "system:auth" });
        try {
          await fs.mkdir(directory, { recursive: true, mode: 0o700 });
          await fs.writeFile(temporary, stringifyMemoryJson(records), { flag: "wx", mode: 0o600 });
          await fs.rename(temporary, filename);
        } catch {
          await fs.rm(temporary, { force: true }).catch(() => undefined);
          throw storageUnavailable();
        }
        emitAuditLog({ category: "auth", action: "import_staged", outcome: "success", target: "system:auth" });
        return { staged: true, verification_required: true };
      });
      pending = change.then(() => undefined, () => undefined);
      return change;
    },

    async verifyExactRead(identity: unknown, policy: unknown): Promise<ReviewedReadScope> {
      const reviewed = parseScope(identity, policy);
      const current = await readDormant();
      if (!uniqueStaged(current.identities, reviewed.identity) || !uniqueStaged(current.policies, reviewed.policy) ||
          current.policies.some(rule => competingRule(rule, reviewed.identity, String(reviewed.policy.resource)))) {
        throw new PortableArchiveError(409, "grant_scope_unverified", "The staged identity and exact scope could not be verified.");
      }
      return reviewed;
    }
  };
}

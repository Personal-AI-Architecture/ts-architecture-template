import { createCipheriv, createDecipheriv, randomBytes, randomUUID, scrypt } from "node:crypto";
import { promises as fs } from "node:fs";
import { join } from "node:path";
import { promisify } from "node:util";
import { CredentialBindingError, requireProtectedEndpoint, type CredentialBinding } from "../types/network";

export interface VaultCredential extends CredentialBinding {
  id: string;
  secret: string;
  issuer_destinations?: string[];
}

interface VaultEnvelope {
  version: 1;
  salt: string;
  nonce: string;
  ciphertext: string;
  tag: string;
}

const derive = promisify(scrypt);
const context = Buffer.from("PAA credential vault v1");
const vaultFile = (root: string) => join(root, "auth", "vault.json");

function decodeEnvelope(value: unknown): VaultEnvelope {
  const envelope = value as VaultEnvelope;
  if (!envelope || envelope.version !== 1 ||
      ![envelope.salt, envelope.nonce, envelope.ciphertext, envelope.tag].every((field) =>
        typeof field === "string" && /^[A-Za-z0-9+/]+={0,2}$/.test(field)) ||
      Buffer.from(envelope.salt, "base64").length !== 16 ||
      Buffer.from(envelope.nonce, "base64").length !== 12 ||
      Buffer.from(envelope.tag, "base64").length !== 16) {
    throw new Error("Unsupported or invalid protected credential vault.");
  }
  return envelope;
}

function normalizeCredential(record: VaultCredential): VaultCredential {
  if (!record || typeof record.id !== "string" || !record.id.trim() ||
      typeof record.secret !== "string" || !record.secret ||
      typeof record.service !== "string" || !record.service.trim() ||
      typeof record.destination !== "string" ||
      typeof record.purpose !== "string" || !record.purpose.trim()) {
    throw new Error("Credential ID, secret, service, destination and purpose are required.");
  }
  const destination = validatedDestination(record.destination);
  let allowed: string[] | undefined;
  if (record.issuer_destinations !== undefined) {
    if (!Array.isArray(record.issuer_destinations) || !record.issuer_destinations.length ||
        record.issuer_destinations.some(value => typeof value !== "string")) {
      throw new Error("Issuer destinations must be a non-empty list of approved endpoints.");
    }
    allowed = [...new Set(record.issuer_destinations.map(validatedDestination))];
    if (!allowed.includes(destination)) throw new CredentialBindingError();
  }
  return { id: record.id, secret: record.secret, service: record.service,
    destination, purpose: record.purpose, ...(allowed ? { issuer_destinations: allowed } : {}) };
}

function validatedDestination(value: string): string {
  requireProtectedEndpoint(value);
  return new URL(value).href;
}

async function key(passphrase: string, salt: Buffer): Promise<Buffer> {
  if (!passphrase) throw new Error("The owner vault passphrase is required.");
  return derive(passphrase, salt, 32) as Promise<Buffer>;
}

async function decrypt(envelope: VaultEnvelope, passphrase: string): Promise<VaultCredential[]> {
  const k = await key(passphrase, Buffer.from(envelope.salt, "base64"));
  try {
    const cipher = createDecipheriv("aes-256-gcm", k, Buffer.from(envelope.nonce, "base64"));
    cipher.setAAD(context);
    cipher.setAuthTag(Buffer.from(envelope.tag, "base64"));
    const clear = Buffer.concat([cipher.update(Buffer.from(envelope.ciphertext, "base64")), cipher.final()]);
    try {
      const records: VaultCredential[] = JSON.parse(clear.toString("utf8"));
      if (!Array.isArray(records)) throw new Error("Vault records must be an array.");
      const normalized = records.map(normalizeCredential);
      if (new Set(normalized.map(({ id }) => id)).size !== normalized.length) {
        throw new Error("Duplicate credential ID.");
      }
      return normalized;
    } finally {
      clear.fill(0);
    }
  } catch {
    throw new Error("The protected credential vault could not be unlocked.");
  } finally {
    k.fill(0);
  }
}

async function encrypt(records: VaultCredential[], passphrase: string): Promise<VaultEnvelope> {
  const salt = randomBytes(16);
  const nonce = randomBytes(12);
  const k = await key(passphrase, salt);
  try {
    const cipher = createCipheriv("aes-256-gcm", k, nonce);
    cipher.setAAD(context);
    const ciphertext = Buffer.concat([cipher.update(JSON.stringify(records), "utf8"), cipher.final()]);
    return { version: 1, salt: salt.toString("base64"), nonce: nonce.toString("base64"),
      ciphertext: ciphertext.toString("base64"), tag: cipher.getAuthTag().toString("base64") };
  } finally {
    k.fill(0);
  }
}

export async function exportProtectedVault(root: string): Promise<VaultEnvelope | null> {
  try {
    return decodeEnvelope(JSON.parse(await fs.readFile(vaultFile(root), "utf8")));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
}

export async function openCredentialVault(root: string, passphrase: string) {
  const envelope = await exportProtectedVault(root);
  if (!envelope) throw new Error("The protected credential vault has not been configured.");
  const records = new Map((await decrypt(envelope, passphrase)).map(record => [record.id, record]));
  return {
    resolve(id: string, binding: CredentialBinding): string {
      const record = records.get(id);
      if (!record || record.service !== binding.service || record.purpose !== binding.purpose ||
          record.destination !== new URL(binding.destination).href ||
          (record.issuer_destinations && !record.issuer_destinations.includes(record.destination))) {
        throw new CredentialBindingError();
      }
      return record.secret;
    }
  };
}

export async function setVaultCredential(root: string, record: VaultCredential, passphrase: string): Promise<void> {
  await changeVault(root, passphrase, records => {
    const candidate = normalizeCredential(record);
    // Preserve restrictions when the owner retains or renames an existing credential value.
    let allowed = candidate.issuer_destinations;
    for (const existing of records) {
      if (existing.secret !== candidate.secret || !existing.issuer_destinations) continue;
      const issuerDestinations = existing.issuer_destinations;
      allowed = allowed ? allowed.filter(endpoint => issuerDestinations.includes(endpoint)) : issuerDestinations;
    }
    if (allowed && !allowed.includes(candidate.destination)) throw new CredentialBindingError();
    const updated = normalizeCredential({ ...candidate, issuer_destinations: allowed });
    return [...records.filter(({ id }) => id !== updated.id), updated];
  });
}

export async function rebindVaultCredential(
  root: string, id: string, destination: string, passphrase: string
): Promise<void> {
  await changeVault(root, passphrase, records => {
    const credential = records.find(record => record.id === id);
    if (!credential) throw new CredentialBindingError();
    const updated = normalizeCredential({ ...credential, destination });
    return records.map(record => record === credential ? updated : record);
  });
}

async function changeVault(
  root: string, passphrase: string, change: (records: VaultCredential[]) => VaultCredential[]
): Promise<void> {
  const directory = join(root, "auth");
  await fs.mkdir(directory, { recursive: true, mode: 0o700 });
  const lockFile = join(directory, "vault-update.lock");
  const lock = await fs.open(lockFile, "wx", 0o600).catch(error => {
    if ((error as NodeJS.ErrnoException).code === "EEXIST") {
      throw new Error("Another owner vault update is in progress.");
    }
    throw error;
  });
  try {
    const envelope = await exportProtectedVault(root);
    const records = envelope ? await decrypt(envelope, passphrase) : [];
    await writeProtectedVault(root, await encrypt(change(records), passphrase));
  } finally {
    await lock.close();
    await fs.rm(lockFile, { force: true });
  }
}

async function writeProtectedVault(root: string, protectedVault: VaultEnvelope): Promise<void> {
  const destination = vaultFile(root);
  const temporary = `${destination}.${randomUUID()}.tmp`;
  try {
    await fs.writeFile(temporary, JSON.stringify(protectedVault), { encoding: "utf8", flag: "wx", mode: 0o600 });
    await fs.rename(temporary, destination);
  } finally {
    await fs.rm(temporary, { force: true });
  }
}

export async function importProtectedVault(root: string, value: unknown, passphrase: string): Promise<void> {
  const envelope = decodeEnvelope(value);
  await decrypt(envelope, passphrase);
  await saveImportedVault(root, envelope);
}

async function saveImportedVault(root: string, envelope: VaultEnvelope): Promise<void> {
  await fs.mkdir(join(root, "auth"), { recursive: true, mode: 0o700 });
  const destination = vaultFile(root);
  const temporary = `${destination}.${randomUUID()}.tmp`;
  try {
    await fs.writeFile(temporary, JSON.stringify(envelope), { encoding: "utf8", flag: "wx", mode: 0o600 });
    await fs.link(temporary, destination);
  } finally {
    await fs.rm(temporary, { force: true });
  }
}

const portablePurposes = new Map([
  ["model.completions", "model.chat"],
  ["mcp.tools", "tool.mcp"]
]);

function decodePortableField(value: unknown, encoding: "hex" | "base64url"): Buffer {
  const pattern = encoding === "hex" ? /^(?:[0-9a-f]{2})+$/i : /^[A-Za-z0-9_-]+={0,2}$/;
  if (typeof value !== "string" || !pattern.test(value)) throw new Error("Invalid portable vault encoding.");
  const decoded = Buffer.from(value, encoding);
  const canonical = encoding === "hex" ? value.toLowerCase() : value.replace(/=+$/, "");
  if (decoded.toString(encoding) !== canonical) throw new Error("Invalid portable vault encoding.");
  return decoded;
}

/** The peer vault keeps the credential reference, destination, purpose and issuer constraints.
 * Its format has no separate service ID, so require the owner's explicit equivalent-service mapping. */
export async function importPortableVault(
  root: string, value: unknown, encodedSourceKey: Buffer, services: ReadonlyMap<string, string>, passphrase: string
): Promise<void> {
  const frame = value as { format?: string; nonce?: unknown; ciphertext?: unknown } | null;
  const encoding = frame?.format === "paa-rust-aes-256-gcm-v1" ? "hex"
    : frame?.format === "paa-python-aes-256-gcm-v1" ? "base64url" : undefined;
  if (!frame || !encoding || Object.keys(frame).length !== 3 || typeof frame.ciphertext !== "string" ||
      frame.ciphertext.length > 8 * 1024 * 1024) {
    throw new Error("Unsupported or invalid portable vault envelope.");
  }
  const nonce = decodePortableField(frame.nonce, encoding);
  const sealed = decodePortableField(frame.ciphertext, encoding);
  if (nonce.length !== 12 || sealed.length < 16) throw new Error("Invalid portable vault envelope.");
  const sourceKey = encodedSourceKey.toString("ascii").trim();
  const decoded = decodePortableField(sourceKey, sourceKey.length === 64 ? "hex" : "base64url");
  let plaintext: Buffer | undefined;
  let clear: Buffer;
  try {
    if (decoded.length !== 32) throw new Error("Invalid independent owner key.");
    const cipher = createDecipheriv("aes-256-gcm", decoded, nonce);
    cipher.setAAD(Buffer.from(frame.format!, "ascii"));
    cipher.setAuthTag(sealed.subarray(-16));
    plaintext = cipher.update(sealed.subarray(0, -16));
    clear = Buffer.concat([plaintext, cipher.final()]);
  } catch {
    throw new Error("The portable vault could not be unlocked with the supplied owner key.");
  } finally {
    plaintext?.fill(0);
    decoded.fill(0);
  }

  try {
    const source = JSON.parse(clear.toString("utf8"));
    if (!source || typeof source !== "object" || Array.isArray(source)) throw new Error("Invalid portable vault bindings.");
    const bindings = Object.entries(source);
    if (services.size !== bindings.length) throw new Error("An explicit service mapping is required for every credential.");
    const credentials = bindings.map(([id, input]) => {
      const entry = input as { destination: string; purpose: string; secret: string; issuer_destinations?: string[] };
      if (!entry || !/^[A-Za-z0-9._-]{1,128}$/.test(id) ||
          Object.keys(entry).some(key => !["destination", "purpose", "secret", "issuer_destinations"].includes(key)) ||
          typeof entry.secret !== "string" || entry.secret.length > 64 * 1024 || /[\u0000\r\n]/u.test(entry.secret) ||
          typeof entry.destination !== "string" || /\s|\?/u.test(entry.destination) ||
          (entry.issuer_destinations !== undefined && (!Array.isArray(entry.issuer_destinations) ||
            entry.issuer_destinations.some(destination => typeof destination !== "string" || /\s|\?/u.test(destination))))) {
        throw new Error("Invalid portable vault binding.");
      }
      const service = services.get(id);
      const purpose = portablePurposes.get(entry.purpose);
      if (!service || !purpose) throw new Error("The portable vault contains an unsupported service or purpose mapping.");
      return normalizeCredential({ id, ...entry, service, purpose });
    });
    await saveImportedVault(root, await encrypt(credentials, passphrase));
  } finally {
    clear.fill(0);
  }
}

export async function verifyEnvironmentBindings(
  root: string, requested: { variable: string; binding: CredentialBinding }[]
): Promise<void> {
  if (!requested.length) return;
  const directory = join(root, "auth");
  const filename = join(directory, "environment-bindings.json");
  let saved: { variable: string; binding: CredentialBinding }[];
  try {
    saved = JSON.parse(await fs.readFile(filename, "utf8"));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    saved = [];
  }
  if (!Array.isArray(saved)) throw new Error("Invalid environment credential bindings.");
  const additions = [];
  for (const { variable, binding } of requested) {
    const destination = new URL(binding.destination).href;
    const approved = saved.filter((record) => record.variable === variable);
    if (!approved.length) {
      additions.push({ variable, binding: { ...binding, destination } });
    } else if (!approved.some(({ binding: value }) =>
      value.destination === destination && value.service === binding.service && value.purpose === binding.purpose)) {
      throw new Error("A configured environment credential does not match its approved binding.");
    }
  }
  if (!additions.length) return;
  const temporary = `${filename}.${randomUUID()}.tmp`;
  await fs.mkdir(directory, { recursive: true, mode: 0o700 });
  try {
    await fs.writeFile(temporary, JSON.stringify([...saved, ...additions]), { encoding: "utf8", flag: "wx", mode: 0o600 });
    await fs.rename(temporary, filename);
  } finally {
    await fs.rm(temporary, { force: true });
  }
}

import { randomUUID } from "node:crypto";
import { appendFileSync, promises as fs } from "node:fs";
import { join } from "node:path";
import { AuditUnavailableError, type StructuredAuditRecord } from "../types/audit";

export async function openAuditStore(authRoot: string) {
  const directory = join(authRoot, "auth");
  await fs.mkdir(directory, { recursive: true, mode: 0o700 });
  const filepath = join(directory, "audit.jsonl");
  let outage: StructuredAuditRecord | undefined;

  function append(record: StructuredAuditRecord): void {
    appendFileSync(filepath, `${JSON.stringify(record)}\n`, { encoding: "utf8", mode: 0o600 });
  }

  return {
    write(record: StructuredAuditRecord): void {
      try {
        if (outage) {
          append(outage);
          outage = undefined;
        }
        append(record);
      } catch {
        if (!outage) {
          outage = { id: randomUUID(), occurred_at: new Date().toISOString(), event: "audit.unavailable",
            actor_id: "system", action: "write", result: "failed", correlation_id: record.correlation_id };
          process.stderr.write(`${JSON.stringify(outage)}\n`);
        }
        throw new AuditUnavailableError();
      }
    },
    async export(): Promise<StructuredAuditRecord[]> {
      try {
        const raw = await fs.readFile(filepath, "utf8");
        return raw.split("\n").filter(Boolean).map((line) => JSON.parse(line));
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
        throw new AuditUnavailableError();
      }
    }
  };
}

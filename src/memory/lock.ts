import { constants, promises as fs } from "node:fs";
import { hostname } from "node:os";
import { join } from "node:path";
import { setTimeout as pause } from "node:timers/promises";

const LOCK_NAME = ".memory-operation.lock";
const WAIT_LIMIT_MS = 2_000;

export class MemoryConflictError extends Error {
  readonly status_code = 409;
  readonly error_code = "memory_conflict";
  constructor(message = "A concurrent Memory operation changed the store.") {
    super(message);
    this.name = "MemoryConflictError";
  }
}

export async function withMemoryLock<T>(root: string, work: () => Promise<T>, lockName = LOCK_NAME): Promise<T> {
  const lock = join(root, lockName);
  const deadline = performance.now() + WAIT_LIMIT_MS;
  let handle;
  for (;;) {
    try {
      handle = await fs.open(lock, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL, 0o600);
      break;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      if (performance.now() >= deadline) {
        throw new MemoryConflictError("A concurrent Memory operation is holding the store lock. An interrupted operation may require offline recovery.");
      }
      await pause(20);
    }
  }
  try {
    await handle.writeFile(JSON.stringify({ pid: process.pid, host: hostname() }) + "\n");
    return await work();
  } finally {
    await handle.close();
    await fs.unlink(lock);
  }
}

// The caller confirms that all instances sharing this root have stopped.
// Never reclaim a live or remote process's lock or a lock by elapsed time.
export async function clearInterruptedMemoryLock(root: string, lockName = LOCK_NAME): Promise<boolean> {
  const lock = join(root, lockName);
  let owner: { pid?: number; host?: string };
  try {
    const raw = await fs.readFile(lock, "utf8");
    owner = raw.trim() ? JSON.parse(raw) : {};
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw error;
  }
  if (owner.host !== undefined && owner.host !== hostname()) {
    throw new Error("The Memory lock belongs to a different machine.");
  }
  if (owner.pid !== undefined) {
    if (!Number.isSafeInteger(owner.pid) || owner.pid <= 0) throw new Error("Invalid Memory lock owner.");
    try {
      process.kill(owner.pid, 0);
      throw new Error("The process holding the Memory lock is still running.");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error;
    }
  }
  await fs.unlink(lock);
  return true;
}

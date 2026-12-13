type Release = () => void;

interface WaitingTurn {
  start(): void;
}

const MAX_TURNS_PER_CONVERSATION = 32;

export function createTurnQueue() {
  const active = new Map<string, WaitingTurn[]>();

  function reserve(id: string): Release {
    if (active.has(id)) throw new Error("The conversation already has an active turn.");
    const waiting: WaitingTurn[] = [];
    active.set(id, waiting);
    return releaseTurn(id, waiting);
  }

  function releaseTurn(id: string, waiting: WaitingTurn[]): Release {
    let released = false;
    return () => {
      if (released) return;
      released = true;
      const next = waiting.shift();
      if (next) next.start();
      else active.delete(id);
    };
  }

  async function acquire(id: string, signal?: AbortSignal): Promise<Release | undefined> {
    if (signal?.aborted) return;
    const waiting = active.get(id);
    if (!waiting) return reserve(id);
    if (waiting.length >= MAX_TURNS_PER_CONVERSATION - 1) return;
    return new Promise((resolve) => {
      const queued = waiting;
      const turn: WaitingTurn = {
        start() {
          signal?.removeEventListener("abort", cancel);
          resolve(releaseTurn(id, queued));
        }
      };
      function cancel() {
        const index = queued.indexOf(turn);
        if (index !== -1) queued.splice(index, 1);
        resolve(undefined);
      }
      queued.push(turn);
      signal?.addEventListener("abort", cancel, { once: true });
    });
  }

  return { acquire, reserve };
}

export function releaseOnStreamEnd<T extends { event: string }>(
  stream: AsyncGenerator<T>, release: Release, signal?: AbortSignal, authSignal?: AbortSignal
): AsyncGenerator<T> {
  const next = stream.next.bind(stream);
  const close = stream.return.bind(stream);
  const fail = stream.throw.bind(stream);
  let started = false;
  function finish() {
    signal?.removeEventListener("abort", cancel);
    release();
  }
  async function read(operation: Promise<IteratorResult<T>>): Promise<IteratorResult<T>> {
    try {
      const result = await operation;
      if (result.done || result.value.event === "done" || result.value.event === "error") finish();
      return result;
    } catch (error) {
      finish();
      throw error;
    }
  }
  function cancel() {
    if (authSignal?.aborted) {
      if (!started) finish();
      return;
    }
    void closed(undefined).catch(() => {});
  }
  async function closed(value: unknown): Promise<IteratorResult<T>> {
    try {
      return await close(value);
    } finally {
      finish();
    }
  }
  stream.next = (...args) => {
    started = true;
    return read(next(...args));
  };
  stream.return = closed;
  stream.throw = (error) => read(fail(error));
  signal?.addEventListener("abort", cancel, { once: true });
  if (signal?.aborted) cancel();
  return stream;
}

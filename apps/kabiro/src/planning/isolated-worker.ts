type UnrefableWorker = Worker & { ref?: () => void; unref?: () => void };

type PooledWorker = {
  worker: UnrefableWorker;
  workerCtor: typeof Worker;
  jobs: number;
  closed: boolean;
  idleTimer: ReturnType<typeof setTimeout> | undefined;
  onMessage: ((event: MessageEvent<unknown>) => void) | undefined;
  onError: (() => void) | undefined;
  onUnexpectedClose: (() => void) | undefined;
};

export function createIsolatedWorkerRunner(options: {
  scriptURL: string;
  maxConcurrent: number;
  timeoutMs: number;
  maxQueued?: number;
  maxJobsPerWorker?: number;
  idleTimeoutMs?: number;
  busyError: () => Error;
  startError?: () => Error;
  timeoutError: () => Error;
  workerError: () => Error;
}) {
  const maxQueued = options.maxQueued ?? 0;
  const maxJobsPerWorker = options.maxJobsPerWorker ?? 50;
  const idleTimeoutMs = options.idleTimeoutMs ?? 30_000;
  const idle: PooledWorker[] = [];
  const waitQueue: Array<{ resolve: () => void; reject: (cause: Error) => void }> = [];
  let active = 0;
  let closed = false;

  function terminateEntry(entry: PooledWorker) {
    entry.closed = true;
    entry.onMessage = undefined;
    entry.onError = undefined;
    entry.onUnexpectedClose = undefined;
    if (entry.idleTimer !== undefined) {
      clearTimeout(entry.idleTimer);
      entry.idleTimer = undefined;
    }
    entry.worker.onmessage = null;
    entry.worker.onerror = null;
    entry.worker.terminate();
  }

  function acquireWorker(): PooledWorker {
    const currentCtor = globalThis.Worker;
    while (idle.length > 0) {
      const entry = idle.pop();
      if (!entry) break;
      if (entry.idleTimer !== undefined) {
        clearTimeout(entry.idleTimer);
        entry.idleTimer = undefined;
      }
      if (!entry.closed && entry.workerCtor === currentCtor && entry.jobs < maxJobsPerWorker) {
        entry.worker.ref?.();
        return entry;
      }
      terminateEntry(entry);
    }
    try {
      const worker = new currentCtor(options.scriptURL, {
        env: {},
        preload: [],
      }) as UnrefableWorker;
      const entry: PooledWorker = {
        worker,
        workerCtor: currentCtor,
        jobs: 0,
        closed: false,
        idleTimer: undefined,
        onMessage: undefined,
        onError: undefined,
        onUnexpectedClose: undefined,
      };
      worker.onmessage = (event: MessageEvent<unknown>) => {
        const handler = entry.onMessage;
        entry.onMessage = undefined;
        // Defer out of Bun's Worker message drain so synchronous caller
        // continuations can immediately reuse the worker cleanly.
        if (handler) setImmediate(() => handler(event));
      };
      worker.onerror = () => {
        const handler = entry.onError;
        entry.onError = undefined;
        if (handler) setImmediate(handler);
      };
      worker.addEventListener("close", () => {
        entry.closed = true;
        if (entry.idleTimer !== undefined) {
          clearTimeout(entry.idleTimer);
          entry.idleTimer = undefined;
        }
        const idx = idle.indexOf(entry);
        if (idx >= 0) idle.splice(idx, 1);
        const fail = entry.onUnexpectedClose;
        entry.onUnexpectedClose = undefined;
        fail?.();
      });
      return entry;
    } catch (cause) {
      if (options.startError) throw options.startError();
      throw cause;
    }
  }

  function releaseWorker(entry: PooledWorker, healthy: boolean) {
    entry.onMessage = undefined;
    entry.onError = undefined;
    entry.onUnexpectedClose = undefined;
    if (
      closed ||
      !healthy ||
      entry.closed ||
      entry.jobs >= maxJobsPerWorker ||
      entry.workerCtor !== globalThis.Worker ||
      idle.length >= options.maxConcurrent
    ) {
      terminateEntry(entry);
      return;
    }
    entry.worker.unref?.();
    entry.idleTimer = setTimeout(() => {
      const idx = idle.indexOf(entry);
      if (idx >= 0) idle.splice(idx, 1);
      terminateEntry(entry);
    }, idleTimeoutMs);
    entry.idleTimer.unref?.();
    idle.push(entry);
  }

  return {
    get active() {
      return active;
    },
    get maxConcurrent() {
      return options.maxConcurrent;
    },
    shutdown() {
      closed = true;
      while (idle.length > 0) {
        const entry = idle.pop();
        if (entry) terminateEntry(entry);
      }
      while (waitQueue.length > 0) {
        waitQueue.shift()?.reject(options.busyError());
      }
    },
    async run<TResponse, TResult>(
      payload: unknown,
      interpret: (data: TResponse) => TResult,
    ): Promise<TResult> {
      if (closed) throw options.busyError();
      if (active < options.maxConcurrent) {
        active++;
      } else {
        if (waitQueue.length >= maxQueued) throw options.busyError();
        await new Promise<void>((resolve, reject) => {
          waitQueue.push({ resolve, reject });
        });
      }
      let entry: PooledWorker | undefined;
      let timer: ReturnType<typeof setTimeout> | undefined;
      let healthy = true;
      try {
        if (closed) throw options.busyError();
        entry = acquireWorker();
        const activeEntry = entry;
        const running = activeEntry.worker;
        return await new Promise<TResult>((resolve, reject) => {
          activeEntry.onUnexpectedClose = () => {
            healthy = false;
            reject(options.workerError());
          };
          timer = setTimeout(() => {
            healthy = false;
            reject(options.timeoutError());
          }, options.timeoutMs);
          activeEntry.onMessage = (event: MessageEvent<unknown>) => {
            try {
              resolve(interpret(event.data as TResponse));
            } catch (cause) {
              reject(cause);
            }
          };
          activeEntry.onError = () => {
            healthy = false;
            reject(options.workerError());
          };
          running.postMessage(payload);
        });
      } finally {
        if (timer !== undefined) clearTimeout(timer);
        if (entry) {
          entry.jobs++;
          releaseWorker(entry, healthy);
        }
        const next = !closed ? waitQueue.shift() : undefined;
        if (next) {
          next.resolve();
        } else {
          active--;
        }
      }
    },
  };
}

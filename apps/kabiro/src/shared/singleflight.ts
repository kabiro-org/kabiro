export function createKeyedQueue() {
  const tails = new Map<string, Promise<void>>();

  async function run<T>(key: string, fn: () => Promise<T>): Promise<T> {
    const previous = tails.get(key) ?? Promise.resolve();
    const { promise: gate, resolve } = Promise.withResolvers<void>();
    const tail = previous.then(() => gate);
    tails.set(key, tail);
    await previous;
    try {
      return await fn();
    } finally {
      resolve();
      if (tails.get(key) === tail) tails.delete(key);
    }
  }

  function tryAcquire(key: string): (() => void) | null {
    if (tails.has(key)) return null;
    const { promise: gate, resolve } = Promise.withResolvers<void>();
    tails.set(key, gate);
    let released = false;
    return () => {
      if (released) return;
      released = true;
      resolve();
      if (tails.get(key) === gate) tails.delete(key);
    };
  }

  return { run, tryAcquire };
}

const runtimeQueue = createKeyedQueue();

export function withRuntimeSingleflight<T>(key: string, fn: () => Promise<T>): Promise<T> {
  return runtimeQueue.run(key, fn);
}

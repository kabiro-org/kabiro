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

  return { run };
}

export function createLiveTTLCache<T>(maxSize = 128) {
  const entries = new Map<string, { at: number; promise: Promise<T> }>();
  return {
    get(
      key: string,
      ttlMS: number,
      load: () => Promise<T>,
      shouldEvict?: (value: T) => boolean,
    ): Promise<T> {
      const hit = entries.get(key);
      const now = Date.now();
      if (hit && now - hit.at < ttlMS) return hit.promise;
      const promise = load()
        .then((res) => {
          if (shouldEvict?.(res) && entries.get(key)?.promise === promise) entries.delete(key);
          return res;
        })
        .catch((cause) => {
          if (entries.get(key)?.promise === promise) entries.delete(key);
          throw cause;
        });
      if (!entries.has(key) && entries.size >= maxSize) {
        const oldest = entries.keys().next().value;
        if (oldest !== undefined) entries.delete(oldest);
      }
      entries.set(key, { at: now, promise });
      return promise;
    },
    delete(key: string) {
      entries.delete(key);
    },
    deletePrefix(prefix?: string) {
      if (!prefix) return void entries.clear();
      for (const k of entries.keys()) if (k.startsWith(prefix)) entries.delete(k);
    },
    clear() {
      entries.clear();
    },
  };
}

const runtimeQueue = createKeyedQueue();

export function withRuntimeSingleflight<T>(key: string, fn: () => Promise<T>): Promise<T> {
  return runtimeQueue.run(key, fn);
}

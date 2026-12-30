export async function runBounded<T>(
  items: readonly T[],
  limit: number,
  work: (item: T, index: number, signal: AbortSignal) => Promise<void>,
  options?: { shouldStop?: () => boolean; signal?: AbortSignal },
): Promise<void> {
  if (!items.length) return;
  let [cursor, failed] = [0, false];
  let firstError: unknown;
  const controller = new AbortController();
  const abort = () => {
    if (!failed) [failed, firstError] = [true, options?.signal?.reason];
    controller.abort(firstError);
  };
  if (options?.signal?.aborted) abort();
  else options?.signal?.addEventListener("abort", abort, { once: true });
  try {
    await Promise.all(
      Array.from({ length: Math.max(1, Math.min(limit, items.length)) }, async () => {
        while (!failed && !options?.shouldStop?.()) {
          const index = cursor++;
          if (index >= items.length) return;
          const item = items[index];
          if (item === undefined) return;
          try {
            await work(item, index, controller.signal);
          } catch (cause) {
            if (!failed) [failed, firstError] = [true, cause];
            controller.abort(firstError);
            return;
          }
        }
      }),
    );
  } finally {
    options?.signal?.removeEventListener("abort", abort);
  }
  if (failed) throw firstError;
}

export function createBoundedSet(max = 512) {
  const set = new Set<string>();
  return {
    has: (id: string) => set.has(id),
    delete: (id: string) => set.delete(id),
    add(id: string) {
      if (set.size >= max && !set.has(id)) set.delete(set.values().next().value as string);
      set.add(id);
    },
  };
}

export function createWorkWatch<K = string>(
  run: (key: K) => void,
  options?: { readonly maxRetries?: number; readonly baseRetryMs?: number },
) {
  let closed = false;
  const timers = new Map<K, ReturnType<typeof setTimeout>>();
  const retries = new Map<K, number>();
  const [maxRetries, baseRetryMs] = [options?.maxRetries ?? 6, options?.baseRetryMs ?? 5_000];

  const clear = (key: K) => {
    const t = timers.get(key);
    if (t) {
      clearTimeout(t);
      timers.delete(key);
    }
  };
  const schedule = (key: K, delayMs: number) => {
    if (closed || timers.has(key)) return;
    const t = setTimeout(() => {
      timers.delete(key);
      if (!closed) run(key);
    }, delayMs);
    t.unref();
    timers.set(key, t);
  };
  return {
    schedule,
    retry(key: K) {
      if (closed) return;
      const attempt = (retries.get(key) ?? 0) + 1;
      if (attempt > maxRetries) return void retries.delete(key);
      retries.set(key, attempt);
      clear(key);
      schedule(key, baseRetryMs * attempt);
    },
    clear,
    reset(key: K) {
      clear(key);
      retries.delete(key);
    },
    close() {
      closed = true;
      for (const t of timers.values()) clearTimeout(t);
      timers.clear();
      retries.clear();
    },
  };
}

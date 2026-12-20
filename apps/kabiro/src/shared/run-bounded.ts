/**
 * Runs an async worker over `items` with at most `limit` concurrent in-flight tasks.
 *
 * Stops scheduling new work on the first thrown error (or once `options.shouldStop()`
 * returns `true`), waits for already-running workers to settle, and rethrows the
 * first failure.
 */
export async function runBounded<T>(
  items: readonly T[],
  limit: number,
  work: (item: T, index: number) => Promise<void>,
  options?: { shouldStop?: () => boolean },
): Promise<void> {
  if (items.length === 0) return;
  const concurrency = Math.max(1, Math.min(limit, items.length));
  let cursor = 0;
  let failed = false;
  let firstError: unknown;

  await Promise.all(
    Array.from({ length: concurrency }, async () => {
      while (!failed && !options?.shouldStop?.()) {
        const index = cursor++;
        if (index >= items.length) return;
        const item = items[index];
        if (item === undefined) return;
        try {
          await work(item, index);
        } catch (cause) {
          if (!failed) {
            failed = true;
            firstError = cause;
          }
          return;
        }
      }
    }),
  );

  if (failed) throw firstError;
}

export function createWorkWatch<K = string>(
  run: (key: K) => void,
  options?: { readonly maxRetries?: number; readonly baseRetryMs?: number },
) {
  let closed = false;
  const timers = new Map<K, ReturnType<typeof setTimeout>>();
  const retries = new Map<K, number>();
  const maxRetries = options?.maxRetries ?? 6;
  const baseRetryMs = options?.baseRetryMs ?? 5_000;

  const clear = (key: K) => {
    const existing = timers.get(key);
    if (existing) {
      clearTimeout(existing);
      timers.delete(key);
    }
  };
  const schedule = (key: K, delayMs: number) => {
    if (closed || timers.has(key)) return;
    const timer = setTimeout(() => {
      timers.delete(key);
      if (!closed) run(key);
    }, delayMs);
    timer.unref();
    timers.set(key, timer);
  };
  return {
    schedule,
    retry(key: K) {
      if (closed) return;
      const attempt = (retries.get(key) ?? 0) + 1;
      if (attempt > maxRetries) {
        retries.delete(key);
        return;
      }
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
      for (const timer of timers.values()) clearTimeout(timer);
      timers.clear();
      retries.clear();
    },
  };
}

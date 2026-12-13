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

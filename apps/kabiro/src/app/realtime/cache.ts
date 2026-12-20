type CacheEntry = { value: unknown; freshUntil?: number | undefined };
type InFlightEntry = { promise: Promise<unknown>; controller: AbortController; waiters: number };

const abortReason = (signal: AbortSignal) =>
  signal.reason ?? new DOMException("Aborted", "AbortError");

export interface LiveQueryCache {
  get(key: string): CacheEntry | undefined;
  set(key: string, value: unknown, freshUntil?: number): void;
  seed(key: string, value: unknown, opts?: { readonly freshMs?: number }): void;
  delete(key: string): void;
  clear(): void;
  clearInFlight(): void;
  version(key: string): number;
  consumeFresh<T>(key: string | undefined, allowFresh: boolean): T | undefined;
  dedupedFetch<T>(
    key: string | undefined,
    allowFresh: boolean,
    signal: AbortSignal,
    run: (signal: AbortSignal) => Promise<T>,
  ): Promise<T>;
}

export function createLiveQueryCache(): LiveQueryCache {
  const entries = new Map<string, CacheEntry>();
  const inFlight = new Map<string, InFlightEntry>();
  const keyVersions = new Map<string, number>();
  let globalEpoch = 0;

  const bumpKey = (key: string) => {
    keyVersions.set(key, (keyVersions.get(key) ?? 0) + 1);
  };

  function set(key: string, value: unknown, freshUntil?: number): void {
    bumpKey(key);
    entries.delete(key);
    entries.set(key, freshUntil !== undefined ? { value, freshUntil } : { value });
    if (entries.size > 48) {
      const oldest = entries.keys().next().value;
      if (oldest !== undefined) entries.delete(oldest);
    }
  }

  return {
    get: (key) => entries.get(key),
    set,
    seed: (key, value, opts) =>
      set(key, value, opts?.freshMs && opts.freshMs > 0 ? Date.now() + opts.freshMs : undefined),
    delete(key) {
      bumpKey(key);
      entries.delete(key);
      const pending = inFlight.get(key);
      if (pending) {
        inFlight.delete(key);
        pending.controller.abort();
      }
    },
    clear() {
      globalEpoch += 1;
      entries.clear();
      keyVersions.clear();
      for (const pending of inFlight.values()) pending.controller.abort();
      inFlight.clear();
    },
    clearInFlight() {
      for (const pending of inFlight.values()) pending.controller.abort();
      inFlight.clear();
    },
    version: (key) => globalEpoch * 1_000_000 + (keyVersions.get(key) ?? 0),
    consumeFresh<T>(key: string | undefined, allowFresh: boolean): T | undefined {
      const entry = key ? entries.get(key) : undefined;
      if (!entry || entry.freshUntil === undefined) return undefined;
      const until = entry.freshUntil;
      entry.freshUntil = undefined;
      return allowFresh && Date.now() <= until ? (entry.value as T) : undefined;
    },
    dedupedFetch<T>(
      key: string | undefined,
      allowFresh: boolean,
      signal: AbortSignal,
      run: (signal: AbortSignal) => Promise<T>,
    ): Promise<T> {
      if (signal.aborted) return Promise.reject(abortReason(signal));
      if (!key || !allowFresh) {
        if (key) {
          bumpKey(key);
          const pending = inFlight.get(key);
          if (pending) {
            inFlight.delete(key);
            pending.controller.abort();
          }
        }
        return run(signal);
      }
      let active = inFlight.get(key);
      if (!active) {
        const controller = new AbortController();
        const created: InFlightEntry = {
          controller,
          waiters: 0,
          promise: run(controller.signal).finally(() => {
            if (inFlight.get(key) === created) inFlight.delete(key);
          }),
        };
        inFlight.set(key, created);
        active = created;
      }
      active.waiters += 1;
      const entry = active;
      return new Promise<T>((resolve, reject) => {
        const onAbort = () => {
          if (--entry.waiters <= 0) {
            if (inFlight.get(key) === entry) inFlight.delete(key);
            entry.controller.abort();
          }
          reject(abortReason(signal));
        };
        signal.addEventListener("abort", onAbort, { once: true });
        (entry.promise as Promise<T>).then(
          (value) => {
            signal.removeEventListener("abort", onAbort);
            resolve(value);
          },
          (err) => {
            signal.removeEventListener("abort", onAbort);
            reject(err);
          },
        );
      });
    },
  };
}

export function prefetchIntoCache<T>(
  cache: LiveQueryCache,
  key: string,
  fetch: (signal: AbortSignal) => Promise<T>,
  freshMs = 10_000,
): Promise<void> {
  if (typeof window === "undefined") return Promise.resolve();
  if (cache.get(key) !== undefined) return Promise.resolve();
  const verBefore = cache.version(key);
  return cache
    .dedupedFetch(key, true, new AbortController().signal, fetch)
    .then((value) => {
      if (cache.version(key) === verBefore) cache.seed(key, value, { freshMs });
    })
    .catch(() => undefined);
}

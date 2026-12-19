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

  function set(key: string, value: unknown, freshUntil?: number): void {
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
    seed(key, value, opts) {
      set(key, value, opts?.freshMs && opts.freshMs > 0 ? Date.now() + opts.freshMs : undefined);
    },
    delete(key) {
      entries.delete(key);
      inFlight.delete(key);
    },
    clear() {
      entries.clear();
      inFlight.clear();
    },
    clearInFlight() {
      inFlight.clear();
    },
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
        if (key) inFlight.delete(key);
        return run(signal);
      }
      let entry = inFlight.get(key);
      if (!entry) {
        const controller = new AbortController();
        const created: InFlightEntry = {
          controller,
          waiters: 0,
          promise: run(controller.signal).finally(() => {
            if (inFlight.get(key) === created) inFlight.delete(key);
          }),
        };
        inFlight.set(key, created);
        entry = created;
      }
      const active = entry;
      active.waiters += 1;
      return new Promise<T>((resolve, reject) => {
        const onAbort = () => {
          if (--active.waiters <= 0) {
            if (inFlight.get(key) === active) inFlight.delete(key);
            active.controller.abort();
          }
          reject(abortReason(signal));
        };
        signal.addEventListener("abort", onAbort, { once: true });
        (active.promise as Promise<T>).then(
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
  const existing = cache.get(key);
  if (existing?.freshUntil !== undefined && Date.now() <= existing.freshUntil)
    return Promise.resolve();
  const controller = new AbortController();
  return cache
    .dedupedFetch(key, true, controller.signal, fetch)
    .then((value) => {
      cache.seed(key, value, { freshMs });
    })
    .catch(() => undefined);
}

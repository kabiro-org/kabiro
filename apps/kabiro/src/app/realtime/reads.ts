import {
  type Accessor,
  affects,
  createContext,
  createMemo,
  createProjection,
  createSignal,
  onCleanup,
  onSettled,
  reconcile,
  refresh,
  untrack,
  useContext,
} from "solid-js";
import { createChangeEffect } from "../../shared/change-effect";
import { plainErrorMessage } from "../../shared/command-error";
import { t } from "../i18n/client";

export { createChangeEffect };

/** Join reads, but never lose an invalidation received during an older read. */
export function createInvalidatedRead(options: {
  read(signal: AbortSignal): Promise<void>;
  visible(): boolean;
  onError?(cause: unknown): void;
}) {
  let pending: Promise<void> | undefined;
  let controller: AbortController | undefined;
  let dirty = false;
  let stopped = false;
  function refresh(): Promise<void> {
    if (stopped) return Promise.resolve();
    dirty = true;
    if (pending) return pending;
    if (!options.visible()) return Promise.resolve();
    pending = (async () => {
      do {
        dirty = false;
        controller = new AbortController();
        try {
          await options.read(controller.signal);
        } catch (cause) {
          if (!stopped && !controller.signal.aborted) options.onError?.(cause);
        }
      } while (dirty && !stopped && options.visible());
    })().finally(() => {
      pending = undefined;
      controller = undefined;
      if (dirty && !stopped && options.visible()) void refresh();
    });
    return pending;
  }
  return {
    refresh,
    stop() {
      stopped = true;
      dirty = false;
      controller?.abort();
    },
  };
}

export const SYSTEM_SCOPE_PROJECT_ID = "00000000-0000-0000-0000-000000000000";
const RECONNECT_MIN_MS = 500;
const RECONNECT_MAX_MS = 15_000;

export type ReadConnectionState =
  | { readonly name: "connecting" | "connected" | "needs-auth" }
  | { readonly name: "disconnected" | "error"; readonly reason: string };

export type ReadScope = {
  projectId: string;
  scope:
    | "lifecycle"
    | "ticket"
    | "conversation"
    | "review"
    | "knowledge"
    | "system"
    | "releases"
    | "inputs"
    | "sources"
    | "personal-coding"
    | "planning"
    | "projects"
    | "usage";
  resourceId: string;
};
type ReadSource = ReadScope | "inbox" | null;
type InvalidationPayload = { projectId: string; scope: string; resourceId: string };
type Observer = { matches(p: InvalidationPayload): boolean; invalidate(): void; resync(): void };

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

export type KabiroReadsContextValue = {
  observe(
    source: Accessor<ReadSource>,
    read: (signal: AbortSignal) => Promise<void>,
    onError?: (cause: unknown) => void,
    initial?: boolean,
  ): () => void;
  errors: Accessor<readonly string[]>;
  retry(): void;
  connection: Accessor<ReadConnectionState>;
  online: Accessor<boolean>;
  cache: LiveQueryCache;
  markNeedsAuth(): void;
  reconnectNow(): void;
};

export const KabiroReads = createContext<KabiroReadsContextValue | null>(null);

export function nextReconnectDelayMs(currentMs: number, random: () => number = Math.random) {
  const clamped = Math.max(RECONNECT_MIN_MS, Math.min(currentMs, RECONNECT_MAX_MS));
  return {
    delayMs: Math.min(Math.round(clamped * (0.75 + random() * 0.5)), RECONNECT_MAX_MS),
    nextBaseMs: Math.min(clamped * 2, RECONNECT_MAX_MS),
  };
}

const readSourceKey = (source: ReadSource): string =>
  !source
    ? ""
    : source === "inbox"
      ? "inbox"
      : `${source.projectId}\0${source.scope}\0${source.resourceId}`;

export function matchesSource(current: ReadSource, payload: InvalidationPayload): boolean {
  if (!current) return false;
  if (current === "inbox") return payload.scope === "inbox";
  if (current.scope !== payload.scope) return false;
  if (current.scope === "projects") return true;
  if (current.scope === "sources" && payload.projectId === SYSTEM_SCOPE_PROJECT_ID) return true;
  return current.projectId === payload.projectId && current.resourceId === payload.resourceId;
}

function isUnauthorizedError(cause: unknown): boolean {
  if (typeof cause !== "object" || cause === null) return false;
  const r = cause as { status?: unknown; code?: unknown };
  return r.status === 401 || r.code === "unauthenticated";
}

const readNavigatorOnline = () => typeof navigator === "undefined" || navigator.onLine !== false;
const isOffline = () => !readNavigatorOnline();

export const browserOnline: Accessor<boolean> = () =>
  useContext(KabiroReads)?.online() ?? readNavigatorOnline();

function parseJsonObject(raw: unknown): Record<string, unknown> | undefined {
  if (typeof raw !== "string") return undefined;
  try {
    const parsed: unknown = JSON.parse(raw);
    return parsed && typeof parsed === "object" ? (parsed as Record<string, unknown>) : undefined;
  } catch {
    return undefined;
  }
}

async function probeSessionAuth(
  signal: AbortSignal,
): Promise<
  { status: "authenticated"; userId?: string } | { status: "unauthenticated" | "unknown" }
> {
  if (typeof fetch !== "function") return { status: "unknown" };
  try {
    const res = await fetch("/api/auth/get-session", { credentials: "same-origin", signal });
    if (res.status === 401 || res.status === 403) return { status: "unauthenticated" };
    if (!res.ok) return { status: "unknown" };
    const body = (await res.json()) as { user?: { id?: unknown } | null } | null;
    if (!body?.user || typeof body !== "object") return { status: "unauthenticated" };
    return typeof body.user.id === "string"
      ? { status: "authenticated", userId: body.user.id }
      : { status: "authenticated" };
  } catch {
    return { status: "unknown" };
  }
}

function attachInvalidationStream(options: {
  observers: ReadonlySet<Observer>;
  cache: LiveQueryCache;
  resyncAll(): void;
  onOnlineChange(online: boolean): void;
  onConnectionChange(state: ReadConnectionState): void;
  isNeedsAuth(): boolean;
  onNeedsAuth(): void;
  onAuthIdentity?(userId: string): void;
}) {
  let stream: EventSource | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let authProbe: AbortController | undefined;
  let delayMs = RECONNECT_MIN_MS;
  let closed = false;
  let everConnected = false;
  let lastWakeAt = 0;

  const open = () => typeof EventSource !== "undefined" && stream?.readyState === EventSource.OPEN;
  const active = (s?: EventSource) =>
    !closed && !options.isNeedsAuth() && (s === undefined || stream === s);
  const clearTimers = () => {
    if (timer !== undefined) clearTimeout(timer);
    timer = undefined;
    authProbe?.abort();
    authProbe = undefined;
  };
  const closeStream = () => {
    stream?.close();
    stream = undefined;
  };
  const scheduleReconnect = () => {
    if (!active() || document.hidden || isOffline()) return;
    const next = nextReconnectDelayMs(delayMs);
    delayMs = next.nextBaseMs;
    if (timer !== undefined) clearTimeout(timer);
    timer = setTimeout(connect, next.delayMs);
  };

  const onError = (cur: EventSource) => {
    if (!active(cur)) return;
    if (document.hidden || isOffline()) {
      if (document.hidden || cur.readyState !== EventSource.CONNECTING) {
        closeStream();
        clearTimers();
      }
      return options.onConnectionChange({
        name: "disconnected",
        reason: isOffline() ? "offline" : "hidden",
      });
    }
    options.onConnectionChange({ name: "error", reason: "Stream connection interrupted" });
    if (cur.readyState === EventSource.CONNECTING) return;
    const wasClosed = cur.readyState === EventSource.CLOSED;
    closeStream();
    clearTimers();
    if (!wasClosed) return scheduleReconnect();
    const probe = new AbortController();
    authProbe = probe;
    void probeSessionAuth(probe.signal).then((result) => {
      if (authProbe === probe) authProbe = undefined;
      if (!active() || probe.signal.aborted) return;
      if (result.status === "unauthenticated") return options.onNeedsAuth();
      if (result.status === "authenticated" && result.userId)
        options.onAuthIdentity?.(result.userId);
      scheduleReconnect();
    });
  };

  const connect = () => {
    if (!active() || typeof EventSource === "undefined") return;
    clearTimers();
    closeStream();
    options.onConnectionChange({ name: "connecting" });
    const cur = new EventSource("/api/events/invalidation", { withCredentials: true });
    stream = cur;
    let skipConnectResync = false;
    cur.addEventListener("ready", () => {
      if (!active(cur)) return;
      delayMs = RECONNECT_MIN_MS;
      options.onConnectionChange({ name: "connected" });
      skipConnectResync = everConnected;
      everConnected = true;
      if (skipConnectResync) options.resyncAll();
    });
    cur.addEventListener("resync", (ev) => {
      if (!active(cur)) return;
      const skip =
        skipConnectResync &&
        parseJsonObject((ev as { data?: unknown }).data)?.["reason"] === "connect";
      skipConnectResync = false;
      if (!skip) options.resyncAll();
    });
    cur.addEventListener("invalidate", (ev) => {
      if (!active(cur) || !(ev instanceof MessageEvent)) return;
      skipConnectResync = false;
      const payload = parseJsonObject(ev.data) as InvalidationPayload | undefined;
      if (!payload) return;
      let matched = false;
      for (const obs of options.observers) {
        if (!obs.matches(payload)) continue;
        if (!matched) {
          matched = true;
          options.cache.clearInFlight();
        }
        obs.invalidate();
      }
    });
    cur.onerror = () => onError(cur);
  };

  const reconnectFresh = () => {
    delayMs = RECONNECT_MIN_MS;
    connect();
  };
  const reconnectOrResync = () => {
    if (!open() && typeof EventSource !== "undefined") {
      reconnectFresh();
      if (everConnected) return;
    }
    options.resyncAll();
  };
  const onOnline = () => {
    options.onOnlineChange(true);
    if (active() && !document.hidden) reconnectOrResync();
  };
  const onOffline = () => {
    options.onOnlineChange(false);
    if (!active()) return;
    clearTimers();
    options.onConnectionChange({ name: "disconnected", reason: "offline" });
  };
  const wake = () => {
    if (!active() || document.hidden || open() || Date.now() - lastWakeAt < 2_000) return;
    lastWakeAt = Date.now();
    reconnectOrResync();
  };
  const onVisibility = () => (document.hidden ? clearTimers() : wake());

  options.onOnlineChange(readNavigatorOnline());
  connect();
  window.addEventListener("online", onOnline);
  window.addEventListener("offline", onOffline);
  window.addEventListener("focus", wake);
  document.addEventListener("visibilitychange", onVisibility);

  return {
    reconnectNow: () => active() && reconnectFresh(),
    stopForNeedsAuth() {
      clearTimers();
      closeStream();
    },
    dispose() {
      if (closed) return;
      closed = true;
      clearTimers();
      window.removeEventListener("online", onOnline);
      window.removeEventListener("offline", onOffline);
      window.removeEventListener("focus", wake);
      document.removeEventListener("visibilitychange", onVisibility);
      closeStream();
    },
  };
}

export function createKabiroReadsContext(options: {
  userId?: Accessor<string | undefined>;
  cache?: LiveQueryCache;
}): KabiroReadsContextValue {
  const cache = options.cache ?? createLiveQueryCache();
  const [errors, setErrors] = createSignal<Record<string, string>>({});
  const [connection, setConnection] = createSignal<ReadConnectionState>({ name: "connecting" });
  const [online, setOnline] = createSignal(readNavigatorOnline());
  const observers = new Set<Observer>();
  let activeAuthIdentity: string | undefined;
  let needsAuth = false;
  let controls: ReturnType<typeof attachInvalidationStream> | undefined;

  const resyncAll = () => {
    if (needsAuth) return;
    cache.clearInFlight();
    for (const obs of observers) obs.resync();
  };
  const syncAuthIdentity = (userId: string | undefined) => {
    if (!userId) return;
    if (activeAuthIdentity !== undefined && activeAuthIdentity !== userId) {
      cache.clear();
      resyncAll();
    }
    activeAuthIdentity = userId;
  };
  if (options.userId) createChangeEffect(options.userId, syncAuthIdentity);

  const markNeedsAuth = () => {
    needsAuth = true;
    activeAuthIdentity = undefined;
    cache.clear();
    controls?.stopForNeedsAuth();
    setConnection({ name: "needs-auth" });
  };
  const reconnectNow = () => {
    if (needsAuth) return;
    controls?.reconnectNow();
    resyncAll();
  };

  onSettled(() => {
    if (typeof window === "undefined" || typeof document === "undefined") return;
    const next = attachInvalidationStream({
      observers,
      cache,
      resyncAll,
      onOnlineChange: setOnline,
      onConnectionChange: setConnection,
      isNeedsAuth: () => needsAuth,
      onNeedsAuth: markNeedsAuth,
      onAuthIdentity: syncAuthIdentity,
    });
    controls = next;
    return () => {
      if (controls === next) controls = undefined;
      next.dispose();
    };
  });

  const observe: KabiroReadsContextValue["observe"] = (source, read, onError, initial = true) => {
    const key = `${crypto.randomUUID()}:read`;
    const clearError = () =>
      setErrors((prev) => {
        if (!(key in prev)) return prev;
        const { [key]: _removed, ...rest } = prev;
        return rest;
      });
    const refresh = createInvalidatedRead({
      read: async (signal) => {
        await untrack(() => read(signal));
        clearError();
      },
      visible: () => !needsAuth && !document.hidden && untrack(() => Boolean(source())),
      onError: (cause) => {
        if (isUnauthorizedError(cause)) markNeedsAuth();
        else setErrors((prev) => ({ ...prev, [key]: t("settingsOps.syncReadsUnavailable") }));
        onError?.(cause);
      },
    });
    const trigger = () => !needsAuth && void refresh.refresh();
    const reg: Observer = {
      matches: (payload) => untrack(() => matchesSource(source(), payload)),
      invalidate: trigger,
      resync: () => untrack(() => Boolean(source())) && trigger(),
    };
    observers.add(reg);
    onCleanup(() => {
      observers.delete(reg);
      refresh.stop();
      clearError();
    });
    if (initial) {
      createChangeEffect(
        () => readSourceKey(source()),
        (val) => {
          clearError();
          if (val !== "") trigger();
        },
      );
    }
    return clearError;
  };

  return {
    observe,
    errors: () => Object.values(errors()),
    retry: () => {
      if (needsAuth) return;
      cache.clearInFlight();
      for (const obs of observers) obs.invalidate();
    },
    connection,
    online,
    cache,
    markNeedsAuth,
    reconnectNow,
  };
}

export function observeKabiroRead(
  source: Accessor<ReadSource>,
  read: (signal: AbortSignal) => Promise<void>,
  onError?: (cause: unknown) => void,
) {
  const owner = useContext(KabiroReads);
  owner?.observe(source, read, onError);
  return Boolean(owner);
}

export const useKabiroReadStatus = () => useContext(KabiroReads);
export const useLiveQueryCache = () => useContext(KabiroReads)?.cache;

export type PlanningQueryError = { readonly message: string; readonly retry?: () => void };
export interface PlanningQueryResult<T> {
  readonly data: Accessor<T>;
  readonly loading: Accessor<boolean>;
  readonly error: Accessor<PlanningQueryError | undefined>;
  readonly retry: () => void;
}

export function toPlanningResult<TData, TScope, TResult>(
  query: LiveQuery<TData, TScope>,
  active: Accessor<boolean>,
  select: (value: TData) => TResult,
): PlanningQueryResult<TResult | undefined> {
  const retry = () => void query.reload();
  return {
    data: () => {
      const value = query.data();
      return value !== undefined ? select(value) : undefined;
    },
    loading: () =>
      !active() ? true : query.loading() || (query.data() === undefined && !query.error()),
    error: () => {
      const message = active() ? query.error() : "";
      return message ? { message, retry } : undefined;
    },
    retry,
  };
}

export type LiveQueryOptions<T, Scope = string> = {
  scope: Accessor<Scope | undefined>;
  readSource: (scope: Scope) => ReadSource;
  fetch: (scope: Scope, signal?: AbortSignal) => Promise<T>;
  fallbackError: string;
  formatError?: (cause: unknown) => string;
  onSuccess?: (value: T, scope: Scope) => void;
  onError?: (cause: unknown, scope: Scope) => void;
  staleCacheKey?: (scope: Scope) => string | undefined;
  shouldRefresh?: () => boolean;
};

export type LiveQuery<T, Scope = string> = {
  data: Accessor<T | undefined>;
  loading: Accessor<boolean>;
  error: Accessor<string>;
  reload: (overrideScope?: Scope) => Promise<void>;
  fetchLatest: (
    overrideScope?: Scope,
    options?: { followInFlight?: boolean },
  ) => Promise<T | undefined>;
  reset: () => void;
  mutate: (next: T | undefined) => void;
  subscribe: (
    listener: (value: T, scope: Scope) => void,
    options?: { replayStale?: boolean; onError?: (cause: unknown, scope: Scope) => void },
  ) => () => void;
};

function sameScope<Scope>(a: Scope, b: Scope): boolean {
  if (Object.is(a, b)) return true;
  if (typeof a !== "object" || typeof b !== "object" || a === null || b === null) return false;
  if (Array.isArray(a) || Array.isArray(b)) {
    return (
      Array.isArray(a) &&
      Array.isArray(b) &&
      a.length === b.length &&
      a.every((item, idx) => sameScope(item, b[idx]))
    );
  }
  const aObj = a as Record<string, unknown>;
  const bObj = b as Record<string, unknown>;
  const aKeys = Object.keys(aObj);
  if (aKeys.length !== Object.keys(bObj).length) return false;
  return aKeys.every((key) => Object.hasOwn(bObj, key) && sameScope(aObj[key], bObj[key]));
}

export function createKeyedListProjection<T extends { readonly id: string }>(
  source: Accessor<readonly T[]>,
): readonly T[] {
  return createProjection<T[]>((draft) => {
    reconcile(source(), "id")(draft);
  }, []);
}

export function createAsyncRead<T>(options: {
  readSource?: Accessor<ReadSource>;
  fetch: (signal: AbortSignal) => Promise<T>;
}) {
  const owner = useKabiroReadStatus();
  const value = createMemo(() => {
    const controller = new AbortController();
    onCleanup(() => controller.abort());
    return options.fetch(controller.signal);
  });
  if (options.readSource) {
    owner?.observe(
      options.readSource,
      async () => {
        refresh(value);
      },
      undefined,
      false,
    );
  }
  return {
    value,
    reload: () => {
      affects(value);
      refresh(value);
    },
  };
}

export function createLiveQuery<T, Scope = string>(
  options: LiveQueryOptions<T, Scope>,
): LiveQuery<T, Scope> {
  const owner = useKabiroReadStatus();
  const cache = owner?.cache ?? createLiveQueryCache();
  const cachedEntry = (scope: Scope | undefined) => {
    const key = scope !== undefined ? options.staleCacheKey?.(scope) : undefined;
    const hit = key ? cache.get(key) : undefined;
    return scope !== undefined && hit
      ? { scope, value: hit.value as T, stale: true as const }
      : undefined;
  };
  const [entry, setEntry] = createSignal<{ scope: Scope; value: T; stale?: boolean } | undefined>(
    cachedEntry(untrack(options.scope)),
  );
  const [loading, setLoading] = createSignal(false);
  const [error, setError] = createSignal("");
  const subscribers = new Set<{
    onValue: (value: T, scope: Scope) => void;
    onError?: ((cause: unknown, scope: Scope) => void) | undefined;
  }>();

  let gen = 0;
  let controller: AbortController | undefined;
  let activeRun: { target: Scope; promise: Promise<T | undefined> } | undefined;
  let disposed = false;

  const cancelInFlight = () => {
    gen++;
    controller?.abort();
    controller = undefined;
    activeRun = undefined;
  };
  const reset = () => {
    if (disposed) return;
    cancelInFlight();
    setError("");
    setLoading(false);
  };
  const warmFromCache = (target: Scope): boolean => {
    const cur = untrack(entry);
    if (cur !== undefined && sameScope(cur.scope, target)) return true;
    const hit = cachedEntry(target);
    if (!hit) return false;
    setEntry(hit);
    return true;
  };
  const notifySuccess = (value: T, scope: Scope) => {
    options.onSuccess?.(value, scope);
    for (const sub of subscribers) sub.onValue(value, scope);
  };
  const commitSuccess = (target: Scope, value: T, cacheKey?: string) => {
    if (cacheKey) cache.set(cacheKey, value);
    setEntry({ scope: target, value });
    setError("");
    setLoading(false);
  };

  const formatRunError = (cause: unknown) =>
    options.formatError
      ? options.formatError(cause)
      : cause instanceof Error
        ? plainErrorMessage(cause.message)
        : options.fallbackError;
  const handleRunError = (cause: unknown, target: Scope) => {
    if (isUnauthorizedError(cause)) owner?.markNeedsAuth();
    setError(formatRunError(cause));
    options.onError?.(cause, target);
    for (const sub of subscribers) sub.onError?.(cause, target);
  };

  function run(
    target: Scope,
    externalSignal?: AbortSignal,
    allowFresh = false,
  ): Promise<T | undefined> {
    if (disposed || externalSignal?.aborted || owner?.connection().name === "needs-auth")
      return Promise.resolve(undefined);
    if (allowFresh && activeRun && sameScope(activeRun.target, target)) return activeRun.promise;
    controller?.abort();
    controller = undefined;
    const reqGen = ++gen;
    const cacheKey = options.staleCacheKey?.(target);
    const fresh = cache.consumeFresh<T>(cacheKey, allowFresh);
    if (fresh !== undefined) {
      commitSuccess(target, fresh);
      notifySuccess(fresh, target);
      return Promise.resolve(fresh);
    }
    const local = new AbortController();
    controller = local;
    const onAbort = () => local.abort();
    externalSignal?.addEventListener("abort", onAbort, { once: true });
    if (!warmFromCache(target)) setLoading(true);
    const isCurrent = () =>
      !disposed &&
      reqGen === gen &&
      !local.signal.aborted &&
      sameScope(untrack(options.scope), target);
    let currentRun: { target: Scope; promise: Promise<T | undefined> } | undefined;
    const promise = (async (): Promise<T | undefined> => {
      let fetched: { value: T } | undefined;
      try {
        const value = await cache.dedupedFetch(cacheKey, allowFresh, local.signal, (sig) =>
          options.fetch(target, sig),
        );
        if (!isCurrent()) return undefined;
        commitSuccess(target, value, cacheKey);
        fetched = { value };
      } catch (cause) {
        if (!isCurrent()) return undefined;
        handleRunError(cause, target);
      } finally {
        externalSignal?.removeEventListener("abort", onAbort);
        if (controller === local) controller = undefined;
        if (activeRun === currentRun) activeRun = undefined;
        if (!disposed && reqGen === gen) setLoading(false);
      }
      if (fetched) notifySuccess(fetched.value, target);
      return fetched?.value;
    })();
    currentRun = { target, promise };
    activeRun = currentRun;
    return promise;
  }

  onCleanup(() => {
    disposed = true;
    cancelInFlight();
  });

  const clearProviderError = owner?.observe(
    () => {
      const cur = options.scope();
      return cur !== undefined ? options.readSource(cur) : null;
    },
    (signal) => {
      if (options.shouldRefresh && !options.shouldRefresh()) return Promise.resolve();
      const cur = untrack(options.scope);
      return cur !== undefined ? run(cur, signal, false).then(() => undefined) : Promise.resolve();
    },
    undefined,
    false,
  );

  createChangeEffect(options.scope, (curScope) => {
    reset();
    clearProviderError?.();
    if (curScope === undefined) return;
    warmFromCache(curScope);
    if (!options.shouldRefresh || options.shouldRefresh()) void run(curScope, undefined, true);
  });

  const data: Accessor<T | undefined> = createMemo(() => {
    if (owner?.connection().name === "needs-auth") return undefined;
    const cur = options.scope();
    const stored = entry();
    return cur !== undefined && stored && sameScope(stored.scope, cur) ? stored.value : undefined;
  });

  const fetchLatest = async (
    overrideScope?: Scope,
    reloadOptions?: { followInFlight?: boolean },
  ): Promise<T | undefined> => {
    const target = overrideScope !== undefined ? overrideScope : untrack(options.scope);
    if (target === undefined) return undefined;
    let result = await run(target);
    if (reloadOptions?.followInFlight) {
      while (result === undefined && activeRun && sameScope(activeRun.target, target)) {
        result = await activeRun.promise;
      }
    }
    return result;
  };

  return {
    data,
    loading,
    error,
    reload: async (overrideScope?: Scope) => {
      await fetchLatest(overrideScope);
    },
    fetchLatest,
    reset,
    mutate(next: T | undefined) {
      if (disposed) return;
      reset();
      const cur = untrack(options.scope);
      const cacheKey = cur !== undefined ? options.staleCacheKey?.(cur) : undefined;
      if (cacheKey) cache.delete(cacheKey);
      if (next === undefined) setEntry(undefined);
      else if (cur !== undefined) {
        if (cacheKey) cache.set(cacheKey, next);
        setEntry({ scope: cur, value: next });
      }
    },
    subscribe(listener, subscribeOptions) {
      const sub = { onValue: listener, onError: subscribeOptions?.onError };
      subscribers.add(sub);
      const cur = untrack(entry);
      const activeScope = untrack(options.scope);
      if (
        cur !== undefined &&
        (!cur.stale || subscribeOptions?.replayStale) &&
        untrack(() => owner?.connection().name) !== "needs-auth" &&
        activeScope !== undefined &&
        sameScope(cur.scope, activeScope)
      ) {
        listener(cur.value, cur.scope);
      }
      return () => {
        subscribers.delete(sub);
      };
    },
  };
}

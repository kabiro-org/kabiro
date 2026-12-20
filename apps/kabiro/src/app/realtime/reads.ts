import {
  type Accessor,
  affects,
  createContext,
  createMemo,
  createProjection,
  createSignal,
  onCleanup,
  onSettled,
  refresh,
  untrack,
  useContext,
} from "solid-js";
import { createChangeEffect, shallowEqual } from "../../shared/change-effect";
import { plainErrorMessage } from "../../shared/command-error";
import { t } from "../i18n/client";
import { createLiveQueryCache, type LiveQueryCache } from "./cache";

export { createChangeEffect, createLiveQueryCache, type LiveQueryCache };

/** Join reads, but never lose an invalidation received during an older read. */
export function createInvalidatedRead(options: {
  read(signal: AbortSignal): Promise<void>;
  visible(): boolean;
  onError?(cause: unknown): void;
}) {
  let pending: Promise<void> | undefined;
  let controller: AbortController | undefined;
  let [dirty, stopped] = [false, false];

  function run(): Promise<void> {
    if (stopped) return Promise.resolve();
    dirty = true;
    if (pending || !options.visible()) return pending ?? Promise.resolve();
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
      pending = controller = undefined;
      if (dirty && !stopped && options.visible()) void run();
    });
    return pending;
  }

  return {
    refresh: run,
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

export type KabiroReadsContextValue = {
  observe(
    source: Accessor<ReadSource>,
    read: (signal: AbortSignal) => Promise<void>,
    onError?: (cause: unknown) => void,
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

export function matchesSource(current: ReadSource, payload: InvalidationPayload): boolean {
  if (!current) return false;
  if (current === "inbox") return payload.scope === "inbox";
  if (current.scope !== payload.scope) return false;
  if (current.scope === "projects") return true;
  if (current.scope === "sources" && payload.projectId === SYSTEM_SCOPE_PROJECT_ID) return true;
  return current.projectId === payload.projectId && current.resourceId === payload.resourceId;
}

const isUnauthorizedError = (cause: unknown): boolean => {
  const r =
    typeof cause === "object" && cause !== null
      ? (cause as { status?: unknown; code?: unknown })
      : undefined;
  return r?.status === 401 || r?.code === "unauthenticated";
};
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
  let [delayMs, closed, everConnected, lastWakeAt] = [RECONNECT_MIN_MS, false, false, 0];

  const open = () => typeof EventSource !== "undefined" && stream?.readyState === EventSource.OPEN;
  const active = (s?: EventSource) =>
    !closed && !options.isNeedsAuth() && (s === undefined || stream === s);
  const clearTimers = () => {
    clearTimeout(timer);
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
    clearTimeout(timer);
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
    let openedOnThisStream = false;
    let sawEventIdOnStream = false;
    cur.addEventListener("ready", (ev) => {
      if (!active(cur)) return;
      delayMs = RECONNECT_MIN_MS;
      options.onConnectionChange({ name: "connected" });
      const evId = (ev as { lastEventId?: unknown }).lastEventId;
      const hasEventId = typeof evId === "string" && evId.length > 0;
      // Native EventSource auto-reconnect sends Last-Event-ID, so trust the server's
      // `resync` event; force a full resync when a fresh EventSource opens or if a
      // reconnect happened without any prior event ID.
      const needsFreshResync = everConnected && (!openedOnThisStream || !sawEventIdOnStream);
      if (hasEventId) sawEventIdOnStream = true;
      skipConnectResync = needsFreshResync;
      openedOnThisStream = true;
      everConnected = true;
      if (needsFreshResync) options.resyncAll();
    });
    cur.addEventListener("resync", (ev) => {
      if (!active(cur)) return;
      const evId = (ev as { lastEventId?: unknown }).lastEventId;
      if (typeof evId === "string" && evId.length > 0) sawEventIdOnStream = true;
      const skip =
        skipConnectResync &&
        parseJsonObject((ev as { data?: unknown }).data)?.["reason"] === "connect";
      skipConnectResync = false;
      if (!skip) options.resyncAll();
    });
    cur.addEventListener("invalidate", (ev) => {
      if (!active(cur) || !(ev instanceof MessageEvent)) return;
      if (ev.lastEventId) sawEventIdOnStream = true;
      skipConnectResync = false;
      const payload = parseJsonObject(ev.data) as InvalidationPayload | undefined;
      if (!payload) return;
      for (const obs of options.observers) {
        if (obs.matches(payload)) obs.invalidate();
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
  const wake = () => {
    if (!active() || document.hidden || open() || Date.now() - lastWakeAt < 2_000) return;
    lastWakeAt = Date.now();
    reconnectOrResync();
  };
  const ac = new AbortController();
  const { signal } = ac;
  options.onOnlineChange(readNavigatorOnline());
  connect();
  window.addEventListener(
    "online",
    () => {
      options.onOnlineChange(true);
      if (active() && !document.hidden) reconnectOrResync();
    },
    { signal },
  );
  window.addEventListener(
    "offline",
    () => {
      options.onOnlineChange(false);
      if (!active()) return;
      clearTimers();
      options.onConnectionChange({ name: "disconnected", reason: "offline" });
    },
    { signal },
  );
  window.addEventListener("focus", wake, { signal });
  document.addEventListener("visibilitychange", () => (document.hidden ? clearTimers() : wake()), {
    signal,
  });

  return {
    reconnectNow: () => active() && reconnectFresh(),
    stopForNeedsAuth() {
      clearTimers();
      closeStream();
    },
    dispose() {
      if (closed) return;
      closed = true;
      ac.abort();
      clearTimers();
      closeStream();
    },
  };
}

export function createKabiroReadsContext(options: {
  userId?: string | Accessor<string | undefined>;
  cache?: LiveQueryCache;
}): KabiroReadsContextValue {
  const cache = options.cache ?? createLiveQueryCache();
  const [errors, setErrors] = createSignal<Record<string, string>>({});
  const [connection, setConnection] = createSignal<ReadConnectionState>({ name: "connecting" });
  const [online, setOnline] = createSignal(readNavigatorOnline());
  const observers = new Set<Observer>();
  let activeAuthIdentity =
    typeof options.userId === "function" ? untrack(options.userId) : options.userId;
  let needsAuth = false;
  let controls: ReturnType<typeof attachInvalidationStream> | undefined;

  const resyncAll = () => {
    if (needsAuth) return;
    cache.clearInFlight();
    for (const obs of observers) obs.resync();
  };
  const markNeedsAuth = () => {
    needsAuth = true;
    activeAuthIdentity = undefined;
    cache.clear();
    controls?.stopForNeedsAuth();
    setConnection({ name: "needs-auth" });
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
      onAuthIdentity: (userId) => {
        if (activeAuthIdentity !== undefined && activeAuthIdentity !== userId) {
          cache.clear();
          resyncAll();
        }
        activeAuthIdentity = userId;
      },
    });
    controls = next;
    return () => {
      if (controls === next) controls = undefined;
      next.dispose();
    };
  });

  const observe: KabiroReadsContextValue["observe"] = (source, read, onError) => {
    const key = `${crypto.randomUUID()}:read`;
    const clearError = () =>
      setErrors((prev) => {
        if (!(key in prev)) return prev;
        const { [key]: _, ...rest } = prev;
        return rest;
      });
    const reader = createInvalidatedRead({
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
    const trigger = () => !needsAuth && void reader.refresh();
    const reg: Observer = {
      matches: (payload) => untrack(() => matchesSource(source(), payload)),
      invalidate: trigger,
      resync: () => untrack(() => Boolean(source())) && trigger(),
    };
    observers.add(reg);
    onCleanup(() => {
      observers.delete(reg);
      reader.stop();
      clearError();
    });
    return clearError;
  };

  return {
    observe,
    errors: () => Object.values(errors()),
    retry() {
      if (needsAuth) return;
      cache.clearInFlight();
      for (const obs of observers) obs.invalidate();
    },
    connection,
    online,
    cache,
    markNeedsAuth,
    reconnectNow() {
      if (needsAuth) return;
      controls?.reconnectNow();
      resyncAll();
    },
  };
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

export const createKeyedListProjection = <T extends { readonly id: string }>(
  source: Accessor<readonly T[]>,
): T[] => createProjection<T[]>(() => [...source()], [], { key: "id" });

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
  if (options.readSource) owner?.observe(options.readSource, async () => void refresh(value));
  return {
    value,
    reload() {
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
    const hit =
      scope !== undefined && options.staleCacheKey?.(scope)
        ? cache.get(options.staleCacheKey(scope) ?? "")
        : undefined;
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

  let [gen, disposed] = [0, false];
  let controller: AbortController | undefined;
  let activeRun: { target: Scope; promise: Promise<T | undefined> } | undefined;

  const cancelInFlight = () => {
    gen++;
    controller?.abort();
    controller = activeRun = undefined;
  };
  const reset = () => {
    if (disposed) return;
    cancelInFlight();
    setError("");
    setLoading(false);
  };
  const warmFromCache = (target: Scope): boolean => {
    const cur = untrack(entry);
    if (cur !== undefined && shallowEqual(cur.scope, target)) return true;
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
  const handleRunError = (cause: unknown, target: Scope) => {
    if (isUnauthorizedError(cause)) owner?.markNeedsAuth();
    setError(
      options.formatError
        ? options.formatError(cause)
        : cause instanceof Error
          ? plainErrorMessage(cause.message)
          : options.fallbackError,
    );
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
    if (allowFresh && activeRun && shallowEqual(activeRun.target, target)) return activeRun.promise;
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
      shallowEqual(untrack(options.scope), target);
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
  );

  createChangeEffect(options.scope, (curScope) => {
    reset();
    clearProviderError?.();
    if (curScope === undefined) return;
    warmFromCache(curScope);
    if (!options.shouldRefresh || options.shouldRefresh()) void run(curScope, undefined, true);
  });

  const fetchLatest = async (
    overrideScope?: Scope,
    reloadOptions?: { followInFlight?: boolean },
  ): Promise<T | undefined> => {
    const target = overrideScope !== undefined ? overrideScope : untrack(options.scope);
    if (target === undefined) return undefined;
    let result = await run(target);
    if (reloadOptions?.followInFlight)
      while (result === undefined && activeRun && shallowEqual(activeRun.target, target))
        result = await activeRun.promise;
    return result;
  };

  return {
    data: createMemo(() => {
      if (owner?.connection().name === "needs-auth") return undefined;
      const [cur, stored] = [options.scope(), entry()];
      return cur !== undefined && stored && shallowEqual(stored.scope, cur)
        ? stored.value
        : undefined;
    }),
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
      const [cur, activeScope] = [untrack(entry), untrack(options.scope)];
      if (
        cur !== undefined &&
        (!cur.stale || subscribeOptions?.replayStale) &&
        untrack(() => owner?.connection().name) !== "needs-auth" &&
        activeScope !== undefined &&
        shallowEqual(cur.scope, activeScope)
      )
        listener(cur.value, cur.scope);
      return () => {
        subscribers.delete(sub);
      };
    },
  };
}

import {
  type Accessor,
  createContext,
  createEffect,
  createMemo,
  createSignal,
  onCleanup,
  type ParentProps,
  untrack,
  useContext,
} from "solid-js";
import { invalidateSharedReads } from "../../platform/server-functions/shared-reads";
import { plainErrorMessage } from "../../shared/command-error";
import { t } from "../i18n/client";
import { createInvalidatedRead } from "./invalidated-read";

export const SYSTEM_SCOPE_PROJECT_ID = "00000000-0000-0000-0000-000000000000";
const SSE_RECONNECT_BASE_MS = 500;
const SSE_RECONNECT_MAX_MS = 15_000;

export function nextReconnectDelayMs(
  currentDelayMs: number,
  random: () => number = Math.random,
): { readonly delayMs: number; readonly nextBaseMs: number } {
  const clamped = Math.max(SSE_RECONNECT_BASE_MS, Math.min(currentDelayMs, SSE_RECONNECT_MAX_MS));
  const jittered = Math.round(clamped * (0.75 + random() * 0.5));
  return {
    delayMs: Math.min(jittered, SSE_RECONNECT_MAX_MS),
    nextBaseMs: Math.min(clamped * 2, SSE_RECONNECT_MAX_MS),
  };
}

export type ReadConnectionState =
  | { readonly name: "connecting" }
  | { readonly name: "connected" }
  | { readonly name: "disconnected"; readonly reason: string }
  | { readonly name: "error"; readonly reason: string }
  | { readonly name: "needs-auth" };

function isHiddenReadDisconnect(state: ReadConnectionState | undefined): boolean {
  return state?.name === "disconnected" && state.reason === "hidden";
}

export type ReadScope = {
  projectId: string;
  scope:
    | "lifecycle"
    | "ticket"
    | "conversation"
    | "review"
    | "knowledge"
    | "agents"
    | "system"
    | "releases"
    | "inputs"
    | "sources"
    | "personal-coding"
    | "planning"
    | "projects";
  resourceId: string;
};
type ReadSource = ReadScope | "inbox" | null;
type ReadObserver = (
  source: Accessor<ReadSource>,
  read: (signal: AbortSignal) => Promise<void>,
  onError?: (cause: unknown) => void,
) => void;
type InvalidationPayload = {
  projectId: string;
  scope: string;
  resourceId: string;
};
type ObserverRegistration = {
  matches(payload: InvalidationPayload): boolean;
  invalidate(): void;
  resync(): void;
};
type StreamControls = {
  reconnectNow(): void;
  stopForNeedsAuth(): void;
  dispose(): void;
};

const KabiroReads = createContext<{
  observe: ReadObserver;
  errors: Accessor<readonly string[]>;
  retry(): void;
  connection: Accessor<ReadConnectionState>;
  markNeedsAuth(): void;
  reconnectNow(): void;
} | null>(null);

export function matchesSource(current: ReadSource, payload: InvalidationPayload): boolean {
  if (!current) return false;
  if (current === "inbox") return payload.scope === "inbox";
  if (current.scope !== payload.scope) return false;
  if (current.scope === "projects") return true;
  if (current.scope === "sources" && payload.projectId === SYSTEM_SCOPE_PROJECT_ID) return true;
  return current.projectId === payload.projectId && current.resourceId === payload.resourceId;
}

function isUnauthorizedError(cause: unknown): boolean {
  return (
    typeof cause === "object" &&
    cause !== null &&
    "status" in cause &&
    (cause as { status?: unknown }).status === 401
  );
}

function isOffline(): boolean {
  return typeof navigator !== "undefined" && navigator.onLine === false;
}

function attachInvalidationStream(options: {
  observers: ReadonlySet<ObserverRegistration>;
  resyncAll(reason?: unknown): void;
  onConnectionChange(state: ReadConnectionState): void;
  isNeedsAuth(): boolean;
}): StreamControls {
  let eventSource: EventSource | undefined;
  let reconnectTimer: ReturnType<typeof setTimeout> | undefined;
  let reconnectDelayMs = SSE_RECONNECT_BASE_MS;
  let closed = false;
  let everConnected = false;
  let seq = 0;
  let lastWakeAt = 0;

  const isStreamOpen = () =>
    typeof EventSource !== "undefined" && eventSource?.readyState === EventSource.OPEN;

  const clearReconnect = () => {
    if (reconnectTimer !== undefined) {
      clearTimeout(reconnectTimer);
      reconnectTimer = undefined;
    }
  };

  const closeStream = () => {
    eventSource?.close();
    eventSource = undefined;
  };

  const handleInvalidate = (event: Event) => {
    if (!(event instanceof MessageEvent) || typeof event.data !== "string") return;
    let payload: InvalidationPayload;
    try {
      payload = JSON.parse(event.data) as InvalidationPayload;
    } catch {
      // Ignore malformed SSE payloads rather than disrupting other observers.
      return;
    }
    const token = `${payload.scope}:${payload.projectId}:${payload.resourceId}:${++seq}`;
    let matched = false;
    for (const observer of options.observers) {
      if (!observer.matches(payload)) continue;
      if (!matched) {
        matched = true;
        invalidateSharedReads(token);
      }
      observer.invalidate();
    }
  };

  const handleStreamError = (stream: EventSource) => {
    if (closed || options.isNeedsAuth() || eventSource !== stream) return;
    if (document.hidden || isOffline()) {
      const reason = isOffline() ? "offline" : "hidden";
      if (stream.readyState !== EventSource.CONNECTING) {
        closeStream();
        clearReconnect();
      }
      options.onConnectionChange({ name: "disconnected", reason });
      return;
    }
    options.onConnectionChange({ name: "error", reason: "Stream connection interrupted" });
    if (stream.readyState === EventSource.CONNECTING) return;
    closeStream();
    const { delayMs, nextBaseMs } = nextReconnectDelayMs(reconnectDelayMs);
    reconnectDelayMs = nextBaseMs;
    clearReconnect();
    reconnectTimer = setTimeout(connect, delayMs);
  };

  const connect = () => {
    if (closed || options.isNeedsAuth() || typeof EventSource === "undefined") return;
    clearReconnect();
    closeStream();
    options.onConnectionChange({ name: "connecting" });
    const stream = new EventSource("/api/events/invalidation", { withCredentials: true });
    eventSource = stream;

    stream.addEventListener("ready", () => {
      if (closed || options.isNeedsAuth() || eventSource !== stream) return;
      reconnectDelayMs = SSE_RECONNECT_BASE_MS;
      options.onConnectionChange({ name: "connected" });
      const reconnected = everConnected;
      everConnected = true;
      if (reconnected) options.resyncAll("sse:reconnect");
    });

    stream.addEventListener("resync", () => {
      if (closed || options.isNeedsAuth() || eventSource !== stream) return;
      options.resyncAll("sse:resync");
    });

    stream.addEventListener("invalidate", (event) => {
      if (closed || options.isNeedsAuth() || eventSource !== stream) return;
      handleInvalidate(event);
    });

    stream.onerror = () => handleStreamError(stream);
  };

  const onOffline = () => {
    if (closed || options.isNeedsAuth()) return;
    clearReconnect();
    options.onConnectionChange({ name: "disconnected", reason: "offline" });
  };

  const onOnline = () => {
    if (closed || options.isNeedsAuth() || document.hidden) return;
    if (!isStreamOpen()) {
      reconnectDelayMs = SSE_RECONNECT_BASE_MS;
      connect();
    }
    options.resyncAll("online");
  };

  const wake = (event: Event) => {
    if (closed || options.isNeedsAuth() || document.hidden) return;
    // Focus and visibilitychange often fire back-to-back on tab return; coalesce within 2s.
    const now = Date.now();
    if (now - lastWakeAt < 2_000) return;
    lastWakeAt = now;
    if (!isStreamOpen() && typeof EventSource !== "undefined") {
      reconnectDelayMs = SSE_RECONNECT_BASE_MS;
      connect();
    }
    options.resyncAll(event);
  };

  const onVisibilityChange = (event: Event) => {
    if (document.hidden) {
      clearReconnect();
      return;
    }
    wake(event);
  };

  connect();
  window.addEventListener("online", onOnline);
  window.addEventListener("offline", onOffline);
  window.addEventListener("focus", wake);
  document.addEventListener("visibilitychange", onVisibilityChange);

  return {
    reconnectNow() {
      if (closed || options.isNeedsAuth()) return;
      reconnectDelayMs = SSE_RECONNECT_BASE_MS;
      connect();
    },
    stopForNeedsAuth() {
      clearReconnect();
      closeStream();
    },
    dispose() {
      closed = true;
      clearReconnect();
      window.removeEventListener("online", onOnline);
      window.removeEventListener("offline", onOffline);
      window.removeEventListener("focus", wake);
      document.removeEventListener("visibilitychange", onVisibilityChange);
      closeStream();
    },
  };
}

export function KabiroReadProvider(props: ParentProps) {
  const [errors, setErrors] = createSignal<Record<string, string>>({});
  const [connection, setConnection] = createSignal<ReadConnectionState>({ name: "connecting" });
  const retries = new Set<() => void>();
  const observers = new Set<ObserverRegistration>();
  let needsAuth = false;
  let streamControls: StreamControls | undefined;

  const resyncAll = (reason?: unknown) => {
    if (needsAuth) return;
    invalidateSharedReads(reason);
    for (const observer of observers) observer.resync();
  };

  const markNeedsAuth = () => {
    needsAuth = true;
    streamControls?.stopForNeedsAuth();
    setConnection({ name: "needs-auth" });
  };

  const reconnectNow = () => {
    if (needsAuth) return;
    streamControls?.reconnectNow();
    resyncAll("manual:reconnect");
  };

  // Single shared lock-free SSE invalidation stream per browser tab.
  // Avoids focus/visibility RPC storms while EventSource is OPEN and healthy.
  createEffect(
    () => true,
    () => {
      if (typeof window === "undefined" || typeof document === "undefined") return;
      const controls = attachInvalidationStream({
        observers,
        resyncAll,
        onConnectionChange: setConnection,
        isNeedsAuth: () => needsAuth,
      });
      streamControls = controls;
      return () => {
        if (streamControls === controls) streamControls = undefined;
        controls.dispose();
      };
    },
  );

  const observe: ReadObserver = (source, read, onError) => {
    const id = crypto.randomUUID();
    const clearError = (key: string) =>
      setErrors((previous) => {
        if (!(key in previous)) return previous;
        const next = { ...previous };
        delete next[key];
        return next;
      });
    let retryTimer: ReturnType<typeof setTimeout> | undefined;
    let retryDelayMS = 1_500;
    const clearRetryTimer = () => {
      if (retryTimer !== undefined) {
        clearTimeout(retryTimer);
        retryTimer = undefined;
      }
    };
    const refresh = createInvalidatedRead({
      read: async (signal) => {
        // The source/SSE observer owns invalidation. The read captures current
        // command scope once and must not subscribe to the values it publishes.
        await untrack(() => read(signal));
        clearRetryTimer();
        retryDelayMS = 1_500;
        clearError(`${id}:read`);
      },
      visible: () => !needsAuth && !document.hidden && untrack(() => Boolean(source())),
      onError: (cause) => {
        if (isUnauthorizedError(cause)) {
          clearRetryTimer();
          markNeedsAuth();
          onError?.(cause);
          return;
        }
        setErrors((previous) => ({
          ...previous,
          [`${id}:read`]: t("settingsOps.syncReadsUnavailable"),
        }));
        onError?.(cause);
        // Self-heal transient read errors with bounded backoff so banners never stick forever.
        if (
          retryTimer === undefined &&
          !needsAuth &&
          !document.hidden &&
          untrack(() => Boolean(source()))
        ) {
          const delay = retryDelayMS;
          retryDelayMS = Math.min(retryDelayMS * 2, 15_000);
          retryTimer = setTimeout(() => {
            retryTimer = undefined;
            if (!needsAuth && !document.hidden && untrack(() => Boolean(source())))
              void refresh.refresh();
          }, delay);
        }
      },
    });
    const retry = () => {
      if (needsAuth) return;
      invalidateSharedReads();
      void refresh.refresh();
    };
    const registration: ObserverRegistration = {
      matches: (payload) => untrack(() => matchesSource(source(), payload)),
      invalidate: () => {
        if (!needsAuth) void refresh.refresh();
      },
      resync: () => {
        if (!needsAuth && untrack(() => Boolean(source()))) void refresh.refresh();
      },
    };
    observers.add(registration);
    retries.add(retry);
    onCleanup(() => {
      clearRetryTimer();
      retries.delete(retry);
      observers.delete(registration);
      refresh.stop();
      setErrors((previous) => {
        const next = { ...previous };
        delete next[`${id}:read`];
        return next;
      });
    });
    const serializedSource = createMemo(() => JSON.stringify(source()));
    createEffect(serializedSource, (serialized) => {
      clearError(`${id}:read`);
      if (!needsAuth && serialized !== "null") void refresh.refresh();
    });
  };
  return KabiroReads({
    value: {
      observe,
      errors: () => Object.values(errors()),
      retry: () => {
        if (needsAuth) return;
        for (const retry of retries) retry();
      },
      connection,
      markNeedsAuth,
      reconnectNow,
    },
    get children() {
      return props.children;
    },
  });
}

// Standalone UI fixtures keep their explicit initial/read actions. Production
// mounts these components under KabiroReadProvider, never a polling fallback.
export function observeKabiroRead(
  source: Accessor<ReadSource>,
  read: (signal: AbortSignal) => Promise<void>,
  onError?: (cause: unknown) => void,
) {
  const owner = useContext(KabiroReads);
  owner?.observe(source, read, onError);
  return Boolean(owner);
}

export function useKabiroReadStatus() {
  return useContext(KabiroReads);
}

export function useKabiroReadConnection() {
  const owner = useContext(KabiroReads);
  return {
    state: (): ReadConnectionState | undefined => owner?.connection(),
    hiddenTabDisconnect: () => isHiddenReadDisconnect(owner?.connection()),
    reconnectNow: () => owner?.reconnectNow(),
    markNeedsAuth: () => owner?.markNeedsAuth(),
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
  /** Optional bounded in-memory stale-while-revalidate key for instant tab revisits. */
  staleCacheKey?: (scope: Scope) => string | undefined;
  /** Optional guard to skip SSE-driven background refreshes (e.g. while a mutation is in flight). */
  shouldRefresh?: () => boolean;
};

export type LiveQuery<T, Scope = string> = {
  data: Accessor<T | undefined>;
  loading: Accessor<boolean>;
  error: Accessor<string>;
  reload: (overrideScope?: Scope) => Promise<void>;
  reset: () => void;
  mutate: (next: T | undefined) => void;
};

function sameScope<Scope>(left: Scope, right: Scope): boolean {
  if (Object.is(left, right)) return true;
  if (typeof left === "object" && typeof right === "object" && left !== null && right !== null) {
    return JSON.stringify(left) === JSON.stringify(right);
  }
  return false;
}

function formatLiveQueryError<T, Scope>(
  options: LiveQueryOptions<T, Scope>,
  cause: unknown,
): string {
  if (options.formatError) return options.formatError(cause);
  return cause instanceof Error ? plainErrorMessage(cause.message) : options.fallbackError;
}

const LIVE_QUERY_STALE_CACHE = new Map<string, unknown>();
const LIVE_QUERY_STALE_CACHE_MAX = 48;

function setStaleCache(key: string, value: unknown): void {
  if (LIVE_QUERY_STALE_CACHE.has(key)) LIVE_QUERY_STALE_CACHE.delete(key);
  LIVE_QUERY_STALE_CACHE.set(key, value);
  if (LIVE_QUERY_STALE_CACHE.size > LIVE_QUERY_STALE_CACHE_MAX) {
    const oldest = LIVE_QUERY_STALE_CACHE.keys().next().value;
    if (oldest !== undefined) LIVE_QUERY_STALE_CACHE.delete(oldest);
  }
}

function shallowEqual(left: unknown, right: unknown): boolean {
  if (Object.is(left, right)) return true;
  if (Array.isArray(left) && Array.isArray(right)) {
    if (left.length !== right.length) return false;
    for (let i = 0; i < left.length; i++) {
      if (!Object.is(left[i], right[i])) return false;
    }
    return true;
  }
  if (
    typeof left === "object" &&
    typeof right === "object" &&
    left !== null &&
    right !== null &&
    Object.getPrototypeOf(left) === Object.prototype &&
    Object.getPrototypeOf(right) === Object.prototype
  ) {
    const leftKeys = Object.keys(left as Record<string, unknown>);
    const rightKeys = Object.keys(right as Record<string, unknown>);
    if (leftKeys.length !== rightKeys.length) return false;
    for (const key of leftKeys) {
      if (
        !Object.hasOwn(right as Record<string, unknown>, key) ||
        !Object.is((left as Record<string, unknown>)[key], (right as Record<string, unknown>)[key])
      ) {
        return false;
      }
    }
    return true;
  }
  return false;
}

/**
 * Solid 2.0-safe effect that memoizes `source` with shallow tuple/object/primitive equality so
 * `effect` only runs when the derived value actually changes (never on identical re-reads or
 * fresh inline `[a, b]` tuples with equal elements).
 */
type ChangeEffectCallback<T> =
  | ((value: T, previous: T | undefined) => () => void)
  | ((value: T, previous: T | undefined) => void);

export function createChangeEffect<T>(
  source: Accessor<T>,
  effect: ChangeEffectCallback<T>,
  options?: { defer?: boolean },
): void {
  const memoized = createMemo(source, { equals: shallowEqual });
  let initialized = false;
  let previous: T | undefined;
  createEffect(memoized, (value) => {
    if (!initialized) {
      initialized = true;
      previous = value;
      if (options?.defer) return;
      return effect(value, undefined);
    }
    const prev = previous;
    previous = value;
    return effect(value, prev);
  });
}

export function createLiveQuery<T, Scope = string>(
  options: LiveQueryOptions<T, Scope>,
): LiveQuery<T, Scope> {
  const initialScope = untrack(options.scope);
  const initialCacheKey =
    initialScope !== undefined ? options.staleCacheKey?.(initialScope) : undefined;
  const initialCached =
    initialCacheKey && LIVE_QUERY_STALE_CACHE.has(initialCacheKey)
      ? (LIVE_QUERY_STALE_CACHE.get(initialCacheKey) as T)
      : undefined;
  const [entry, setEntry] = createSignal<{ scope: Scope; value: T } | undefined>(
    initialScope !== undefined && initialCached !== undefined
      ? { scope: initialScope, value: initialCached }
      : undefined,
  );
  const [loading, setLoading] = createSignal(false);
  const [error, setError] = createSignal("");
  let generation = 0;
  let controller: AbortController | undefined;
  let disposed = false;

  const abortInFlight = () => {
    controller?.abort();
    controller = undefined;
  };

  function reset() {
    if (disposed) return;
    generation++;
    abortInFlight();
    setError("");
    setLoading(false);
  }

  function warmFromCache(targetScope: Scope, cacheKey: string | undefined): boolean {
    const currentEntry = untrack(entry);
    if (currentEntry !== undefined && sameScope(currentEntry.scope, targetScope)) return true;
    if (cacheKey === undefined || !LIVE_QUERY_STALE_CACHE.has(cacheKey)) return false;
    setEntry({ scope: targetScope, value: LIVE_QUERY_STALE_CACHE.get(cacheKey) as T });
    return true;
  }

  async function run(targetScope: Scope, externalSignal?: AbortSignal): Promise<void> {
    if (disposed || externalSignal?.aborted) return;
    abortInFlight();
    const requestGeneration = ++generation;
    const localController = new AbortController();
    controller = localController;
    const onExternalAbort = () => localController.abort();
    externalSignal?.addEventListener("abort", onExternalAbort, { once: true });

    const isCurrent = () =>
      !disposed &&
      requestGeneration === generation &&
      !localController.signal.aborted &&
      sameScope(untrack(options.scope), targetScope);

    const cacheKey = options.staleCacheKey?.(targetScope);
    if (!warmFromCache(targetScope, cacheKey)) setLoading(true);
    try {
      const value = await options.fetch(targetScope, localController.signal);
      if (!isCurrent()) return;
      if (cacheKey) setStaleCache(cacheKey, value);
      setEntry({ scope: targetScope, value });
      setError("");
      options.onSuccess?.(value, targetScope);
    } catch (cause) {
      if (!isCurrent()) return;
      setError(formatLiveQueryError(options, cause));
      options.onError?.(cause, targetScope);
    } finally {
      externalSignal?.removeEventListener("abort", onExternalAbort);
      if (controller === localController) controller = undefined;
      if (!disposed && requestGeneration === generation) setLoading(false);
    }
  }

  async function reload(overrideScope?: Scope): Promise<void> {
    const target = overrideScope !== undefined ? overrideScope : untrack(options.scope);
    if (target === undefined) return;
    await run(target);
  }

  function mutate(next: T | undefined) {
    if (disposed) return;
    generation++;
    abortInFlight();
    setLoading(false);
    setError("");
    const currentScope = untrack(options.scope);
    const cacheKey = currentScope !== undefined ? options.staleCacheKey?.(currentScope) : undefined;
    if (next === undefined) {
      if (cacheKey) LIVE_QUERY_STALE_CACHE.delete(cacheKey);
      setEntry(undefined);
      return;
    }
    if (currentScope !== undefined) {
      if (cacheKey) setStaleCache(cacheKey, next);
      setEntry({ scope: currentScope, value: next });
    }
  }

  const hasReadProvider = Boolean(useKabiroReadStatus());
  let lastScope: Scope | undefined;
  let hasLastScope = false;
  let lastReadSourceKey: string | undefined;

  onCleanup(() => {
    disposed = true;
    generation++;
    abortInFlight();
  });

  createEffect(options.scope, (currentScope) => {
    if (hasLastScope && sameScope(lastScope, currentScope)) return;
    const isInitial = !hasLastScope;
    lastScope = currentScope;
    hasLastScope = true;
    reset();
    if (currentScope === undefined) {
      lastReadSourceKey = undefined;
      return;
    }
    const source = untrack(() => options.readSource(currentScope));
    const sourceKey = JSON.stringify(source);
    const sameReadSource = !isInitial && sourceKey === lastReadSourceKey;
    lastReadSourceKey = sourceKey;
    if (!hasReadProvider || source === null || sameReadSource) void run(currentScope);
  });

  observeKabiroRead(
    () => {
      const currentScope = options.scope();
      return currentScope !== undefined ? options.readSource(currentScope) : null;
    },
    (signal) => {
      if (options.shouldRefresh && !options.shouldRefresh()) return Promise.resolve();
      const currentScope = untrack(options.scope);
      if (currentScope === undefined) return Promise.resolve();
      lastReadSourceKey = JSON.stringify(untrack(() => options.readSource(currentScope)));
      return run(currentScope, signal);
    },
  );

  const data: Accessor<T | undefined> = () => {
    const currentScope = options.scope();
    const stored = entry();
    if (currentScope === undefined || !stored) return undefined;
    return sameScope(stored.scope, currentScope) ? stored.value : undefined;
  };

  return { data, loading, error, reload, reset, mutate };
}

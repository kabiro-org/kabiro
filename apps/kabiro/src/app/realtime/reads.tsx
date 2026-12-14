import {
  type Accessor,
  createContext,
  createEffect,
  createMemo,
  createSignal,
  onCleanup,
  onSettled,
  type ParentProps,
  untrack,
  useContext,
} from "solid-js";
import { invalidateSharedReads } from "../../platform/server-functions/shared-reads";
import { createChangeEffect } from "../../shared/change-effect";
import { plainErrorMessage } from "../../shared/command-error";
import { t } from "../i18n/client";
import { createInvalidatedRead } from "./invalidated-read";

export { createChangeEffect };

export const SYSTEM_SCOPE_PROJECT_ID = "00000000-0000-0000-0000-000000000000";
const SSE_RECONNECT_BASE_MS = 500;
const SSE_RECONNECT_MAX_MS = 15_000;

type AuthProbeResult =
  | { readonly status: "authenticated"; readonly userId?: string | undefined }
  | { readonly status: "unauthenticated" }
  | { readonly status: "unknown" };

const PARSE_FAILED = Symbol("parse-failed");

async function probeSessionAuth(signal: AbortSignal): Promise<AuthProbeResult> {
  if (typeof fetch !== "function") return { status: "unknown" };
  try {
    const response = await fetch("/api/auth/get-session", { credentials: "same-origin", signal });
    if (response.status === 401 || response.status === 403) return { status: "unauthenticated" };
    if (!response.ok) return { status: "unknown" };
    const body: unknown = await response.json().catch(() => PARSE_FAILED);
    if (body === PARSE_FAILED) return { status: "unknown" };
    if (
      body === null ||
      typeof body !== "object" ||
      !("user" in body) ||
      !(body as { user?: unknown }).user
    ) {
      return { status: "unauthenticated" };
    }
    const user = (body as { user: { id?: unknown } }).user;
    return { status: "authenticated", userId: typeof user.id === "string" ? user.id : undefined };
  } catch {
    return { status: "unknown" };
  }
}

export function nextReconnectDelayMs(
  currentDelayMs: number,
  random: () => number = Math.random,
): { readonly delayMs: number; readonly nextBaseMs: number } {
  const clamped = Math.max(SSE_RECONNECT_BASE_MS, Math.min(currentDelayMs, SSE_RECONNECT_MAX_MS));
  return {
    delayMs: Math.min(Math.round(clamped * (0.75 + random() * 0.5)), SSE_RECONNECT_MAX_MS),
    nextBaseMs: Math.min(clamped * 2, SSE_RECONNECT_MAX_MS),
  };
}

export type ReadConnectionState =
  | { readonly name: "connecting" }
  | { readonly name: "connected" }
  | { readonly name: "disconnected"; readonly reason: string }
  | { readonly name: "error"; readonly reason: string }
  | { readonly name: "needs-auth" };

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
    | "projects"
    | "usage";
  resourceId: string;
};
type ReadSource = ReadScope | "inbox" | null;
type ReadObserver = (
  source: Accessor<ReadSource>,
  read: (signal: AbortSignal) => Promise<void>,
  onError?: (cause: unknown) => void,
) => void;
type InvalidationPayload = { projectId: string; scope: string; resourceId: string };
type ObserverRegistration = {
  matches(payload: InvalidationPayload): boolean;
  invalidate(): void;
  resync(): void;
};
type StreamControls = { reconnectNow(): void; stopForNeedsAuth(): void; dispose(): void };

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

export function isUnauthorizedError(cause: unknown): boolean {
  if (typeof cause !== "object" || cause === null) return false;
  const record = cause as { status?: unknown; code?: unknown };
  return record.status === 401 || record.code === "unauthenticated";
}

const [onlineSignal, setOnlineSignal] = createSignal(
  typeof navigator === "undefined" || navigator.onLine !== false,
);
const onlineSubscribers = new Set<(online: boolean) => void>();
let onlineListenerActive = false;

const publishOnline = (online: boolean) => {
  setOnlineSignal(online);
  for (const subscriber of onlineSubscribers) subscriber(online);
};

function ensureOnlineListeners(): void {
  if (onlineListenerActive || typeof window === "undefined") return;
  onlineListenerActive = true;
  window.addEventListener("online", () => publishOnline(true));
  window.addEventListener("offline", () => publishOnline(false));
}

/** Shared reactive browser online/offline state backed by a single window listener pair. */
export const browserOnline: Accessor<boolean> = () => {
  ensureOnlineListeners();
  return onlineSignal();
};

const isOffline = () => typeof navigator !== "undefined" && navigator.onLine === false;

function attachInvalidationStream(options: {
  observers: ReadonlySet<ObserverRegistration>;
  resyncAll(reason?: unknown): void;
  onConnectionChange(state: ReadConnectionState): void;
  isNeedsAuth(): boolean;
  onNeedsAuth(): void;
  onAuthIdentity?(userId: string): void;
}): StreamControls {
  let eventSource: EventSource | undefined;
  let reconnectTimer: ReturnType<typeof setTimeout> | undefined;
  let authProbeController: AbortController | undefined;
  let reconnectDelayMs = SSE_RECONNECT_BASE_MS;
  let closed = false;
  let everConnected = false;
  let seq = 0;
  let lastWakeAt = 0;

  const isStreamOpen = () =>
    typeof EventSource !== "undefined" && eventSource?.readyState === EventSource.OPEN;
  const isActive = (stream?: EventSource) =>
    !closed && !options.isNeedsAuth() && (stream === undefined || eventSource === stream);

  const clearTimers = () => {
    if (reconnectTimer !== undefined) {
      clearTimeout(reconnectTimer);
      reconnectTimer = undefined;
    }
    authProbeController?.abort();
    authProbeController = undefined;
  };
  const closeStream = () => {
    eventSource?.close();
    eventSource = undefined;
  };

  const scheduleReconnect = () => {
    if (!isActive() || document.hidden || isOffline()) return;
    const { delayMs, nextBaseMs } = nextReconnectDelayMs(reconnectDelayMs);
    reconnectDelayMs = nextBaseMs;
    if (reconnectTimer !== undefined) clearTimeout(reconnectTimer);
    reconnectTimer = setTimeout(connect, delayMs);
  };

  const handleInvalidate = (event: Event) => {
    if (!(event instanceof MessageEvent) || typeof event.data !== "string") return;
    let payload: InvalidationPayload;
    try {
      payload = JSON.parse(event.data) as InvalidationPayload;
    } catch {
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
    if (!isActive(stream)) return;
    if (document.hidden || isOffline()) {
      const reason = isOffline() ? "offline" : "hidden";
      if (document.hidden || stream.readyState !== EventSource.CONNECTING) {
        closeStream();
        clearTimers();
      }
      options.onConnectionChange({ name: "disconnected", reason });
      return;
    }
    options.onConnectionChange({ name: "error", reason: "Stream connection interrupted" });
    if (stream.readyState === EventSource.CONNECTING) return;
    const wasClosed = stream.readyState === EventSource.CLOSED;
    closeStream();
    clearTimers();
    if (!wasClosed) {
      scheduleReconnect();
      return;
    }
    const probeController = new AbortController();
    authProbeController = probeController;
    void probeSessionAuth(probeController.signal).then((result) => {
      if (authProbeController === probeController) authProbeController = undefined;
      if (!isActive() || probeController.signal.aborted) return;
      if (result.status === "unauthenticated") {
        options.onNeedsAuth();
        return;
      }
      if (result.status === "authenticated" && result.userId) {
        options.onAuthIdentity?.(result.userId);
      }
      scheduleReconnect();
    });
  };

  const connect = () => {
    if (!isActive() || typeof EventSource === "undefined") return;
    clearTimers();
    closeStream();
    options.onConnectionChange({ name: "connecting" });
    const stream = new EventSource("/api/events/invalidation", { withCredentials: true });
    eventSource = stream;
    let skipConnectResync = false;

    stream.addEventListener("ready", () => {
      if (!isActive(stream)) return;
      reconnectDelayMs = SSE_RECONNECT_BASE_MS;
      options.onConnectionChange({ name: "connected" });
      const reconnected = everConnected;
      everConnected = true;
      skipConnectResync = reconnected;
      if (reconnected) options.resyncAll("sse:reconnect");
    });

    stream.addEventListener("resync", (event) => {
      if (!isActive(stream)) return;
      let reason: unknown;
      const rawData = (event as { data?: unknown } | undefined)?.data;
      if (typeof rawData === "string") {
        try {
          const parsed: unknown = JSON.parse(rawData);
          if (parsed && typeof parsed === "object" && "reason" in parsed) {
            reason = (parsed as { reason?: unknown }).reason;
          }
        } catch {
          // Malformed resync payload still triggers a safe full resync.
        }
      }
      const skip = skipConnectResync && reason === "connect";
      skipConnectResync = false;
      if (!skip) options.resyncAll("sse:resync");
    });

    stream.addEventListener("invalidate", (event) => {
      if (!isActive(stream)) return;
      skipConnectResync = false;
      handleInvalidate(event);
    });

    stream.onerror = () => handleStreamError(stream);
  };

  const handleOnlineChange = (online: boolean) => {
    if (!isActive()) return;
    if (!online) {
      clearTimers();
      options.onConnectionChange({ name: "disconnected", reason: "offline" });
      return;
    }
    if (document.hidden) return;
    if (!isStreamOpen()) {
      reconnectDelayMs = SSE_RECONNECT_BASE_MS;
      connect();
      if (everConnected) return;
    }
    options.resyncAll("online");
  };

  const wake = (event: Event) => {
    if (!isActive() || document.hidden || isStreamOpen()) return;
    const now = Date.now();
    if (now - lastWakeAt < 2_000) return;
    lastWakeAt = now;
    if (typeof EventSource !== "undefined") {
      reconnectDelayMs = SSE_RECONNECT_BASE_MS;
      connect();
      if (everConnected) return;
    }
    options.resyncAll(event);
  };

  const onVisibilityChange = (event: Event) => {
    if (document.hidden) clearTimers();
    else wake(event);
  };

  connect();
  ensureOnlineListeners();
  onlineSubscribers.add(handleOnlineChange);
  window.addEventListener("focus", wake);
  document.addEventListener("visibilitychange", onVisibilityChange);

  return {
    reconnectNow() {
      if (!isActive()) return;
      reconnectDelayMs = SSE_RECONNECT_BASE_MS;
      connect();
    },
    stopForNeedsAuth() {
      clearTimers();
      closeStream();
    },
    dispose() {
      closed = true;
      clearTimers();
      onlineSubscribers.delete(handleOnlineChange);
      window.removeEventListener("focus", wake);
      document.removeEventListener("visibilitychange", onVisibilityChange);
      closeStream();
    },
  };
}

let activeAuthIdentity: string | undefined;

function syncAuthIdentity(userId: string | undefined): void {
  if (!userId) return;
  if (activeAuthIdentity !== undefined && activeAuthIdentity !== userId) {
    clearLiveQueryCache();
  }
  activeAuthIdentity = userId;
}

export function KabiroReadProvider(props: ParentProps & { userId?: string }) {
  const [errors, setErrors] = createSignal<Record<string, string>>({});
  const [connection, setConnection] = createSignal<ReadConnectionState>({ name: "connecting" });
  const retries = new Set<() => void>();
  const observers = new Set<ObserverRegistration>();
  let needsAuth = false;
  let streamControls: StreamControls | undefined;

  createChangeEffect(() => props.userId, syncAuthIdentity);

  const resyncAll = (reason?: unknown) => {
    if (needsAuth) return;
    invalidateSharedReads(Symbol(typeof reason === "string" ? reason : "resync"));
    for (const observer of observers) observer.resync();
  };

  const markNeedsAuth = () => {
    needsAuth = true;
    activeAuthIdentity = undefined;
    clearLiveQueryCache();
    streamControls?.stopForNeedsAuth();
    setConnection({ name: "needs-auth" });
  };

  const reconnectNow = () => {
    if (needsAuth) return;
    streamControls?.reconnectNow();
    resyncAll("manual:reconnect");
  };

  onSettled(() => {
    if (typeof window === "undefined" || typeof document === "undefined") return;
    const controls = attachInvalidationStream({
      observers,
      resyncAll,
      onConnectionChange: setConnection,
      isNeedsAuth: () => needsAuth,
      onNeedsAuth: markNeedsAuth,
      onAuthIdentity: syncAuthIdentity,
    });
    streamControls = controls;
    return () => {
      if (streamControls === controls) streamControls = undefined;
      controls.dispose();
    };
  });

  const observe: ReadObserver = (source, read, onError) => {
    const key = `${crypto.randomUUID()}:read`;
    const clearError = () =>
      setErrors((prev) => {
        if (!(key in prev)) return prev;
        const next = { ...prev };
        delete next[key];
        return next;
      });
    const refresh = createInvalidatedRead({
      read: async (signal) => {
        await untrack(() => read(signal));
        clearError();
      },
      visible: () => !needsAuth && !document.hidden && untrack(() => Boolean(source())),
      onError: (cause) => {
        if (isUnauthorizedError(cause)) {
          markNeedsAuth();
        } else {
          setErrors((prev) => ({ ...prev, [key]: t("settingsOps.syncReadsUnavailable") }));
        }
        onError?.(cause);
      },
    });
    const retry = () => {
      if (!needsAuth) void refresh.refresh();
    };
    const registration: ObserverRegistration = {
      matches: (payload) => untrack(() => matchesSource(source(), payload)),
      invalidate: retry,
      resync: () => {
        if (!needsAuth && untrack(() => Boolean(source()))) void refresh.refresh();
      },
    };
    observers.add(registration);
    retries.add(retry);
    onCleanup(() => {
      retries.delete(retry);
      observers.delete(registration);
      refresh.stop();
      clearError();
    });
    const serializedSource = createMemo(() => JSON.stringify(source()));
    createEffect(serializedSource, (serialized) => {
      clearError();
      if (!needsAuth && serialized !== "null") void refresh.refresh();
    });
  };

  return KabiroReads({
    value: {
      observe,
      errors: () => Object.values(errors()),
      retry: () => {
        if (needsAuth) return;
        invalidateSharedReads(Symbol("retry"));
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

export function useKabiroReadConnection() {
  const owner = useContext(KabiroReads);
  return {
    state: (): ReadConnectionState | undefined => owner?.connection(),
    hiddenTabDisconnect: () => {
      const state = owner?.connection();
      return state?.name === "disconnected" && state.reason === "hidden";
    },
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
  staleCacheKey?: (scope: Scope) => string | undefined;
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

const sameScope = <Scope,>(left: Scope, right: Scope): boolean =>
  Object.is(left, right) ||
  (typeof left === "object" &&
    typeof right === "object" &&
    left !== null &&
    right !== null &&
    JSON.stringify(left) === JSON.stringify(right));

const LIVE_QUERY_STALE_CACHE = new Map<string, unknown>();
const LIVE_QUERY_FRESH_UNTIL = new Map<string, number>();
const LIVE_QUERY_STALE_CACHE_MAX = 48;

function setStaleCache(key: string, value: unknown): void {
  LIVE_QUERY_STALE_CACHE.delete(key);
  LIVE_QUERY_STALE_CACHE.set(key, value);
  if (LIVE_QUERY_STALE_CACHE.size > LIVE_QUERY_STALE_CACHE_MAX) {
    const oldest = LIVE_QUERY_STALE_CACHE.keys().next().value;
    if (oldest !== undefined) {
      LIVE_QUERY_STALE_CACHE.delete(oldest);
      LIVE_QUERY_FRESH_UNTIL.delete(oldest);
    }
  }
}

export function getLiveQueryCache<T>(key: string): T | undefined {
  if (!LIVE_QUERY_STALE_CACHE.has(key)) return undefined;
  const value = LIVE_QUERY_STALE_CACHE.get(key) as T;
  setStaleCache(key, value);
  return value;
}

export function seedLiveQueryCache(
  key: string,
  value: unknown,
  options?: { readonly freshMs?: number },
): void {
  setStaleCache(key, value);
  if (options?.freshMs && options.freshMs > 0) {
    LIVE_QUERY_FRESH_UNTIL.set(key, Date.now() + options.freshMs);
  } else {
    LIVE_QUERY_FRESH_UNTIL.delete(key);
  }
}
export const deleteLiveQueryCache = (key: string): void => {
  LIVE_QUERY_STALE_CACHE.delete(key);
  LIVE_QUERY_FRESH_UNTIL.delete(key);
};
export const clearLiveQueryCache = (): void => {
  LIVE_QUERY_STALE_CACHE.clear();
  LIVE_QUERY_FRESH_UNTIL.clear();
};

function consumeFreshCache<T>(key: string | undefined, allowFreshCache: boolean): T | undefined {
  if (!key) return undefined;
  const freshUntil = LIVE_QUERY_FRESH_UNTIL.get(key);
  if (freshUntil === undefined) return undefined;
  LIVE_QUERY_FRESH_UNTIL.delete(key);
  if (!allowFreshCache || Date.now() > freshUntil || !LIVE_QUERY_STALE_CACHE.has(key)) {
    return undefined;
  }
  return LIVE_QUERY_STALE_CACHE.get(key) as T;
}

export function createLiveQuery<T, Scope = string>(
  options: LiveQueryOptions<T, Scope>,
): LiveQuery<T, Scope> {
  const initialScope = untrack(options.scope);
  const initialKey = initialScope !== undefined ? options.staleCacheKey?.(initialScope) : undefined;
  const initialCached =
    initialKey && LIVE_QUERY_STALE_CACHE.has(initialKey)
      ? (LIVE_QUERY_STALE_CACHE.get(initialKey) as T)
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
    const cur = untrack(entry);
    if (cur !== undefined && sameScope(cur.scope, targetScope)) return true;
    if (cacheKey === undefined || !LIVE_QUERY_STALE_CACHE.has(cacheKey)) return false;
    setEntry({ scope: targetScope, value: LIVE_QUERY_STALE_CACHE.get(cacheKey) as T });
    return true;
  }

  const formatRunError = (cause: unknown) =>
    options.formatError
      ? options.formatError(cause)
      : cause instanceof Error
        ? plainErrorMessage(cause.message)
        : options.fallbackError;

  async function run(
    targetScope: Scope,
    externalSignal?: AbortSignal,
    allowFreshCache = false,
  ): Promise<void> {
    if (disposed || externalSignal?.aborted) return;
    abortInFlight();
    const requestGeneration = ++generation;
    const cacheKey = options.staleCacheKey?.(targetScope);
    const freshValue = consumeFreshCache<T>(cacheKey, allowFreshCache);
    if (freshValue !== undefined) {
      setEntry({ scope: targetScope, value: freshValue });
      setError("");
      setLoading(false);
      options.onSuccess?.(freshValue, targetScope);
      return;
    }

    const localController = new AbortController();
    controller = localController;
    const onExternalAbort = () => localController.abort();
    externalSignal?.addEventListener("abort", onExternalAbort, { once: true });

    const isCurrent = () =>
      !disposed &&
      requestGeneration === generation &&
      !localController.signal.aborted &&
      sameScope(untrack(options.scope), targetScope);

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
      setError(formatRunError(cause));
      options.onError?.(cause, targetScope);
    } finally {
      externalSignal?.removeEventListener("abort", onExternalAbort);
      if (controller === localController) controller = undefined;
      if (!disposed && requestGeneration === generation) setLoading(false);
    }
  }

  async function reload(overrideScope?: Scope): Promise<void> {
    const target = overrideScope !== undefined ? overrideScope : untrack(options.scope);
    if (target !== undefined) await run(target);
  }

  function mutate(next: T | undefined) {
    if (disposed) return;
    generation++;
    abortInFlight();
    setLoading(false);
    setError("");
    const currentScope = untrack(options.scope);
    const cacheKey = currentScope !== undefined ? options.staleCacheKey?.(currentScope) : undefined;
    if (cacheKey) LIVE_QUERY_FRESH_UNTIL.delete(cacheKey);
    if (next === undefined) {
      if (cacheKey) LIVE_QUERY_STALE_CACHE.delete(cacheKey);
      setEntry(undefined);
    } else if (currentScope !== undefined) {
      if (cacheKey) setStaleCache(cacheKey, next);
      setEntry({ scope: currentScope, value: next });
    }
  }

  const hasReadProvider = Boolean(useKabiroReadStatus());
  onCleanup(() => {
    disposed = true;
    generation++;
    abortInFlight();
  });

  let lastReadSourceKey: string | undefined;
  createChangeEffect(options.scope, (currentScope) => {
    reset();
    if (currentScope === undefined) {
      lastReadSourceKey = undefined;
      return;
    }
    warmFromCache(currentScope, options.staleCacheKey?.(currentScope));
    const source = untrack(() => options.readSource(currentScope));
    const sourceKey = JSON.stringify(source);
    const sameReadSource = lastReadSourceKey !== undefined && sourceKey === lastReadSourceKey;
    lastReadSourceKey = sourceKey;
    if (!hasReadProvider || source === null || sameReadSource)
      void run(currentScope, undefined, true);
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
      return run(currentScope, signal, true);
    },
  );

  const data: Accessor<T | undefined> = createMemo(() => {
    const currentScope = options.scope();
    const stored = entry();
    return currentScope !== undefined && stored && sameScope(stored.scope, currentScope)
      ? stored.value
      : undefined;
  });

  return { data, loading, error, reload, reset, mutate };
}

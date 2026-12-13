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

type AuthProbeResult =
  | { readonly status: "authenticated"; readonly userId?: string | undefined }
  | { readonly status: "unauthenticated" }
  | { readonly status: "unknown" };

async function probeSessionAuth(signal: AbortSignal): Promise<AuthProbeResult> {
  if (typeof fetch !== "function") return { status: "unknown" };
  try {
    const response = await fetch("/api/auth/get-session", {
      credentials: "same-origin",
      signal,
    });
    if (response.status === 401 || response.status === 403) {
      return { status: "unauthenticated" };
    }
    if (!response.ok) return { status: "unknown" };
    let body: unknown;
    try {
      body = await response.json();
    } catch {
      // Non-JSON 2xx (e.g. proxy maintenance page) is not proof of session expiry.
      return { status: "unknown" };
    }
    if (
      body === null ||
      typeof body !== "object" ||
      !("user" in body) ||
      !(body as { user?: unknown }).user
    ) {
      return { status: "unauthenticated" };
    }
    const user = (body as { user: { id?: unknown } }).user;
    return {
      status: "authenticated",
      userId: typeof user.id === "string" ? user.id : undefined,
    };
  } catch {
    // Offline/network/abort exceptions are transient — keep reconnecting with backoff.
    return { status: "unknown" };
  }
}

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

export function isUnauthorizedError(cause: unknown): boolean {
  if (typeof cause !== "object" || cause === null) return false;
  if ("status" in cause && (cause as { status?: unknown }).status === 401) return true;
  if ("code" in cause && (cause as { code?: unknown }).code === "unauthenticated") return true;
  return false;
}

const [onlineSignal, setOnlineSignal] = createSignal(
  typeof navigator === "undefined" || navigator.onLine !== false,
);
const onlineSubscribers = new Set<(online: boolean) => void>();
let onlineListenerActive = false;

const handleBrowserOnline = () => {
  setOnlineSignal(true);
  for (const subscriber of onlineSubscribers) subscriber(true);
};

const handleBrowserOffline = () => {
  setOnlineSignal(false);
  for (const subscriber of onlineSubscribers) subscriber(false);
};

function ensureOnlineListeners(): void {
  if (onlineListenerActive || typeof window === "undefined") return;
  onlineListenerActive = true;
  window.addEventListener("online", handleBrowserOnline);
  window.addEventListener("offline", handleBrowserOffline);
}

/** Shared reactive browser online/offline state backed by a single window listener pair. */
export const browserOnline: Accessor<boolean> = () => {
  ensureOnlineListeners();
  return onlineSignal();
};

function isOffline(): boolean {
  return typeof navigator !== "undefined" && navigator.onLine === false;
}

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

  const clearReconnect = () => {
    if (reconnectTimer !== undefined) {
      clearTimeout(reconnectTimer);
      reconnectTimer = undefined;
    }
  };

  const clearAuthProbe = () => {
    authProbeController?.abort();
    authProbeController = undefined;
  };

  const closeStream = () => {
    eventSource?.close();
    eventSource = undefined;
  };

  const scheduleReconnect = () => {
    if (closed || options.isNeedsAuth() || document.hidden || isOffline()) return;
    const { delayMs, nextBaseMs } = nextReconnectDelayMs(reconnectDelayMs);
    reconnectDelayMs = nextBaseMs;
    clearReconnect();
    reconnectTimer = setTimeout(connect, delayMs);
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
      if (document.hidden || stream.readyState !== EventSource.CONNECTING) {
        closeStream();
        clearReconnect();
        clearAuthProbe();
      }
      options.onConnectionChange({ name: "disconnected", reason });
      return;
    }
    options.onConnectionChange({ name: "error", reason: "Stream connection interrupted" });
    if (stream.readyState === EventSource.CONNECTING) return;
    const wasClosed = stream.readyState === EventSource.CLOSED;
    closeStream();
    clearReconnect();
    if (!wasClosed) {
      scheduleReconnect();
      return;
    }
    clearAuthProbe();
    const probeController = new AbortController();
    authProbeController = probeController;
    void probeSessionAuth(probeController.signal).then((result) => {
      if (authProbeController === probeController) authProbeController = undefined;
      if (closed || options.isNeedsAuth() || probeController.signal.aborted) return;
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
    if (closed || options.isNeedsAuth() || typeof EventSource === "undefined") return;
    clearReconnect();
    clearAuthProbe();
    closeStream();
    options.onConnectionChange({ name: "connecting" });
    const stream = new EventSource("/api/events/invalidation", { withCredentials: true });
    eventSource = stream;

    let skipConnectResync = false;

    stream.addEventListener("ready", () => {
      if (closed || options.isNeedsAuth() || eventSource !== stream) return;
      reconnectDelayMs = SSE_RECONNECT_BASE_MS;
      options.onConnectionChange({ name: "connected" });
      const reconnected = everConnected;
      everConnected = true;
      skipConnectResync = reconnected;
      if (reconnected) {
        options.resyncAll("sse:reconnect");
      }
    });

    stream.addEventListener("resync", (event) => {
      if (closed || options.isNeedsAuth() || eventSource !== stream) return;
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
      if (skipConnectResync && reason === "connect") {
        skipConnectResync = false;
        return;
      }
      skipConnectResync = false;
      options.resyncAll("sse:resync");
    });

    stream.addEventListener("invalidate", (event) => {
      if (closed || options.isNeedsAuth() || eventSource !== stream) return;
      skipConnectResync = false;
      handleInvalidate(event);
    });

    stream.onerror = () => handleStreamError(stream);
  };

  const handleOnlineChange = (online: boolean) => {
    if (!online) {
      if (closed || options.isNeedsAuth()) return;
      clearReconnect();
      clearAuthProbe();
      options.onConnectionChange({ name: "disconnected", reason: "offline" });
      return;
    }
    if (closed || options.isNeedsAuth() || document.hidden) return;
    if (!isStreamOpen()) {
      reconnectDelayMs = SSE_RECONNECT_BASE_MS;
      connect();
    }
    options.resyncAll("online");
  };

  const wake = (event: Event) => {
    if (closed || options.isNeedsAuth() || document.hidden) return;
    if (isStreamOpen()) return;
    // Focus and visibilitychange often fire back-to-back on tab return; coalesce within 2s.
    const now = Date.now();
    if (now - lastWakeAt < 2_000) return;
    lastWakeAt = now;
    if (typeof EventSource !== "undefined") {
      reconnectDelayMs = SSE_RECONNECT_BASE_MS;
      connect();
    }
    options.resyncAll(event);
  };

  const onVisibilityChange = (event: Event) => {
    if (document.hidden) {
      clearReconnect();
      clearAuthProbe();
      return;
    }
    wake(event);
  };

  connect();
  ensureOnlineListeners();
  onlineSubscribers.add(handleOnlineChange);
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
      clearAuthProbe();
      closeStream();
    },
    dispose() {
      closed = true;
      clearReconnect();
      clearAuthProbe();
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
    LIVE_QUERY_STALE_CACHE.clear();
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

  createChangeEffect(
    () => props.userId,
    (userId) => {
      syncAuthIdentity(userId);
    },
  );

  const resyncAll = (reason?: unknown) => {
    if (needsAuth) return;
    invalidateSharedReads(Symbol(typeof reason === "string" ? reason : "resync"));
    for (const observer of observers) observer.resync();
  };

  const markNeedsAuth = () => {
    needsAuth = true;
    activeAuthIdentity = undefined;
    LIVE_QUERY_STALE_CACHE.clear();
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
        onNeedsAuth: markNeedsAuth,
        onAuthIdentity: syncAuthIdentity,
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
        const cause = Symbol("retry");
        invalidateSharedReads(cause);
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

export function getLiveQueryCache<T>(key: string): T | undefined {
  if (!LIVE_QUERY_STALE_CACHE.has(key)) return undefined;
  const value = LIVE_QUERY_STALE_CACHE.get(key) as T;
  LIVE_QUERY_STALE_CACHE.delete(key);
  LIVE_QUERY_STALE_CACHE.set(key, value);
  return value;
}

export function seedLiveQueryCache(key: string, value: unknown): void {
  setStaleCache(key, value);
}

export function deleteLiveQueryCache(key: string): void {
  LIVE_QUERY_STALE_CACHE.delete(key);
}

export function clearLiveQueryCache(): void {
  LIVE_QUERY_STALE_CACHE.clear();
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
      const cleanup = effect(value, undefined);
      return typeof cleanup === "function" ? cleanup : undefined;
    }
    const prev = previous;
    previous = value;
    const cleanup = effect(value, prev);
    return typeof cleanup === "function" ? cleanup : undefined;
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

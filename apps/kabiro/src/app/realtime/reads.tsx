import {
  type Accessor,
  createContext,
  createEffect,
  createMemo,
  createSignal,
  flush,
  onCleanup,
  onSettled,
  type ParentProps,
  untrack,
  useContext,
} from "solid-js";
import { createChangeEffect } from "../../shared/change-effect";
import { plainErrorMessage } from "../../shared/command-error";
import { t } from "../i18n/client";
import { createInvalidatedRead } from "./invalidated-read";

export { createChangeEffect };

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
type InvalidationPayload = { projectId: string; scope: string; resourceId: string };
type Observer = { matches(p: InvalidationPayload): boolean; invalidate(): void; resync(): void };

const KabiroReads = createContext<{
  observe(
    source: Accessor<ReadSource>,
    read: (signal: AbortSignal) => Promise<void>,
    onError?: (cause: unknown) => void,
  ): void;
  errors: Accessor<readonly string[]>;
  retry(): void;
  connection: Accessor<ReadConnectionState>;
  markNeedsAuth(): void;
  reconnectNow(): void;
} | null>(null);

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

export function isUnauthorizedError(cause: unknown): boolean {
  if (typeof cause !== "object" || cause === null) return false;
  const r = cause as { status?: unknown; code?: unknown };
  return r.status === 401 || r.code === "unauthenticated";
}

const [onlineSignal, setOnlineSignal] = createSignal(
  typeof navigator === "undefined" || navigator.onLine !== false,
);
const onlineSubs = new Set<(online: boolean) => void>();
let onlineListening = false;
function ensureOnlineListeners(): void {
  if (onlineListening || typeof window === "undefined") return;
  onlineListening = true;
  const emit = (online: boolean) => {
    setOnlineSignal(online);
    for (const sub of onlineSubs) sub(online);
  };
  window.addEventListener("online", () => emit(true));
  window.addEventListener("offline", () => emit(false));
}
export const browserOnline: Accessor<boolean> = () => {
  ensureOnlineListeners();
  return onlineSignal();
};
const isOffline = () => typeof navigator !== "undefined" && navigator.onLine === false;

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
    if (!body || typeof body !== "object" || !body.user) return { status: "unauthenticated" };
    const userId = typeof body.user.id === "string" ? body.user.id : undefined;
    return userId ? { status: "authenticated", userId } : { status: "authenticated" };
  } catch {
    return { status: "unknown" };
  }
}

function attachInvalidationStream(options: {
  observers: ReadonlySet<Observer>;
  resyncAll(): void;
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
          IN_FLIGHT.clear();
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
  const onOnline = (online: boolean) => {
    if (!active()) return;
    if (!online) {
      clearTimers();
      return options.onConnectionChange({ name: "disconnected", reason: "offline" });
    }
    if (document.hidden) return;
    if (!open()) {
      reconnectFresh();
      if (everConnected) return;
    }
    options.resyncAll();
  };
  const wake = () => {
    if (!active() || document.hidden || open() || Date.now() - lastWakeAt < 2_000) return;
    lastWakeAt = Date.now();
    if (typeof EventSource !== "undefined") {
      reconnectFresh();
      if (everConnected) return;
    }
    options.resyncAll();
  };
  const onVisibility = () => (document.hidden ? clearTimers() : wake());

  connect();
  ensureOnlineListeners();
  onlineSubs.add(onOnline);
  window.addEventListener("focus", wake);
  document.addEventListener("visibilitychange", onVisibility);

  return {
    reconnectNow: () => active() && reconnectFresh(),
    stopForNeedsAuth() {
      clearTimers();
      closeStream();
    },
    dispose() {
      closed = true;
      clearTimers();
      onlineSubs.delete(onOnline);
      window.removeEventListener("focus", wake);
      document.removeEventListener("visibilitychange", onVisibility);
      closeStream();
    },
  };
}

let activeAuthIdentity: string | undefined;

export function KabiroReadProvider(props: ParentProps & { userId?: string }) {
  const [errors, setErrors] = createSignal<Record<string, string>>({});
  const [connection, setConnection] = createSignal<ReadConnectionState>({ name: "connecting" });
  const retries = new Set<() => void>();
  const observers = new Set<Observer>();
  let needsAuth = false;
  let controls: ReturnType<typeof attachInvalidationStream> | undefined;

  const resyncAll = () => {
    if (needsAuth) return;
    IN_FLIGHT.clear();
    for (const obs of observers) obs.resync();
  };
  const syncAuthIdentity = (userId: string | undefined) => {
    if (!userId) return;
    if (activeAuthIdentity !== undefined && activeAuthIdentity !== userId) {
      clearLiveQueryCache();
      resyncAll();
    }
    activeAuthIdentity = userId;
  };
  createChangeEffect(() => props.userId, syncAuthIdentity);

  const markNeedsAuth = () => {
    needsAuth = true;
    activeAuthIdentity = undefined;
    clearLiveQueryCache();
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
      resyncAll,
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

  const observe = (
    source: Accessor<ReadSource>,
    read: (signal: AbortSignal) => Promise<void>,
    onError?: (cause: unknown) => void,
  ) => {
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
    const retry = () => !needsAuth && void refresh.refresh();
    const reg: Observer = {
      matches: (payload) => untrack(() => matchesSource(source(), payload)),
      invalidate: retry,
      resync: () => !needsAuth && untrack(() => Boolean(source())) && void refresh.refresh(),
    };
    observers.add(reg);
    retries.add(retry);
    onCleanup(() => {
      retries.delete(retry);
      observers.delete(reg);
      refresh.stop();
      clearError();
    });
    const serialized = createMemo(() => JSON.stringify(source()));
    createEffect(serialized, (val) => {
      clearError();
      if (!needsAuth && val !== "null") void refresh.refresh();
    });
  };

  return KabiroReads({
    value: {
      observe,
      errors: () => Object.values(errors()),
      retry: () => {
        if (needsAuth) return;
        IN_FLIGHT.clear();
        for (const fn of retries) fn();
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
      const s = owner?.connection();
      return s?.name === "disconnected" && s.reason === "hidden";
    },
    reconnectNow: () => owner?.reconnectNow(),
    markNeedsAuth: () => owner?.markNeedsAuth(),
  };
}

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
      if (!active()) return undefined;
      const message = query.error();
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

const sameScope = <Scope,>(a: Scope, b: Scope): boolean =>
  Object.is(a, b) ||
  (typeof a === "object" &&
    typeof b === "object" &&
    a !== null &&
    b !== null &&
    JSON.stringify(a) === JSON.stringify(b));

type InFlightEntry = {
  promise: Promise<unknown>;
  controller: AbortController;
  waiters: number;
};

const STALE_CACHE = new Map<string, unknown>();
const FRESH_UNTIL = new Map<string, number>();
const IN_FLIGHT = new Map<string, InFlightEntry>();

function setStaleCache(key: string, value: unknown): void {
  STALE_CACHE.delete(key);
  STALE_CACHE.set(key, value);
  if (STALE_CACHE.size > 48) {
    const oldest = STALE_CACHE.keys().next().value;
    if (oldest !== undefined) {
      STALE_CACHE.delete(oldest);
      FRESH_UNTIL.delete(oldest);
    }
  }
}

export function getLiveQueryCache<T>(key: string): T | undefined {
  if (!STALE_CACHE.has(key)) return undefined;
  const value = STALE_CACHE.get(key) as T;
  setStaleCache(key, value);
  return value;
}

export function seedLiveQueryCache(
  key: string,
  value: unknown,
  opts?: { readonly freshMs?: number },
): void {
  setStaleCache(key, value);
  if (opts?.freshMs && opts.freshMs > 0) FRESH_UNTIL.set(key, Date.now() + opts.freshMs);
  else FRESH_UNTIL.delete(key);
}
export const deleteLiveQueryCache = (key: string): void => {
  STALE_CACHE.delete(key);
  FRESH_UNTIL.delete(key);
  IN_FLIGHT.delete(key);
};
export const clearLiveQueryCache = (): void => {
  STALE_CACHE.clear();
  FRESH_UNTIL.clear();
  IN_FLIGHT.clear();
};

function consumeFreshCache<T>(key: string | undefined, allowFresh: boolean): T | undefined {
  if (!key) return undefined;
  const until = FRESH_UNTIL.get(key);
  if (until === undefined) return undefined;
  FRESH_UNTIL.delete(key);
  return allowFresh && Date.now() <= until && STALE_CACHE.has(key)
    ? (STALE_CACHE.get(key) as T)
    : undefined;
}

function dedupedFetch<T>(
  key: string | undefined,
  allowFresh: boolean,
  signal: AbortSignal,
  run: (signal: AbortSignal) => Promise<T>,
): Promise<T> {
  if (signal.aborted) {
    return Promise.reject(signal.reason ?? new DOMException("Aborted", "AbortError"));
  }
  if (!key || !allowFresh) {
    if (key) IN_FLIGHT.delete(key);
    return run(signal);
  }
  let entry = IN_FLIGHT.get(key);
  if (!entry) {
    const controller = new AbortController();
    const created: InFlightEntry = {
      controller,
      waiters: 0,
      promise: run(controller.signal).finally(() => {
        if (IN_FLIGHT.get(key) === created) IN_FLIGHT.delete(key);
      }),
    };
    IN_FLIGHT.set(key, created);
    entry = created;
  }
  const active = entry;
  active.waiters += 1;
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => {
      active.waiters -= 1;
      if (active.waiters <= 0) {
        if (IN_FLIGHT.get(key) === active) IN_FLIGHT.delete(key);
        active.controller.abort();
      }
      reject(signal.reason ?? new DOMException("Aborted", "AbortError"));
    };
    signal.addEventListener("abort", onAbort, { once: true });
    (active.promise as Promise<T>).then(
      (value) => {
        signal.removeEventListener("abort", onAbort);
        resolve(value);
      },
      (error) => {
        signal.removeEventListener("abort", onAbort);
        reject(error);
      },
    );
  });
}

export function createLiveQuery<T, Scope = string>(
  options: LiveQueryOptions<T, Scope>,
): LiveQuery<T, Scope> {
  const owner = useKabiroReadStatus();
  const initialScope = untrack(options.scope);
  const initialKey = initialScope !== undefined ? options.staleCacheKey?.(initialScope) : undefined;
  const [entry, setEntry] = createSignal<{ scope: Scope; value: T; stale?: boolean } | undefined>(
    initialScope !== undefined && initialKey && STALE_CACHE.has(initialKey)
      ? { scope: initialScope, value: STALE_CACHE.get(initialKey) as T, stale: true }
      : undefined,
  );
  const [loading, setLoading] = createSignal(false);
  const [error, setError] = createSignal("");
  const listeners = new Set<(value: T, scope: Scope) => void>();
  const errorListeners = new Set<(cause: unknown, scope: Scope) => void>();
  const notifySuccess = (value: T, scope: Scope) => {
    options.onSuccess?.(value, scope);
    for (const listener of listeners) listener(value, scope);
  };
  const notifyError = (cause: unknown, scope: Scope) => {
    options.onError?.(cause, scope);
    for (const listener of errorListeners) listener(cause, scope);
  };
  let gen = 0;
  let controller: AbortController | undefined;
  let activeRun: { target: Scope; promise: Promise<T | undefined> } | undefined;
  let disposed = false;

  const abortInFlight = () => {
    controller?.abort();
    controller = undefined;
  };
  const reset = () => {
    if (disposed) return;
    gen++;
    abortInFlight();
    activeRun = undefined;
    setError("");
    setLoading(false);
  };
  const warmFromCache = (target: Scope, cacheKey: string | undefined): boolean => {
    const cur = untrack(entry);
    if (cur !== undefined && sameScope(cur.scope, target)) return true;
    if (cacheKey === undefined || !STALE_CACHE.has(cacheKey)) return false;
    setEntry({ scope: target, value: STALE_CACHE.get(cacheKey) as T, stale: true });
    return true;
  };
  const formatRunError = (cause: unknown) =>
    options.formatError
      ? options.formatError(cause)
      : cause instanceof Error
        ? plainErrorMessage(cause.message)
        : options.fallbackError;

  const commitSuccess = (target: Scope, value: T, cacheKey?: string) => {
    if (cacheKey) setStaleCache(cacheKey, value);
    setEntry({ scope: target, value });
    setError("");
    setLoading(false);
  };

  async function executeRun(
    target: Scope,
    cacheKey: string | undefined,
    allowFresh: boolean,
    reqGen: number,
    local: AbortController,
    runEntry: { target: Scope; promise: Promise<T | undefined> },
    cleanup: () => void,
  ): Promise<T | undefined> {
    const isCurrent = () =>
      !disposed &&
      reqGen === gen &&
      !local.signal.aborted &&
      sameScope(untrack(options.scope), target);
    let fetched: { value: T } | undefined;
    try {
      const value = await dedupedFetch(cacheKey, allowFresh, local.signal, (sig) =>
        options.fetch(target, sig),
      );
      if (!isCurrent()) return undefined;
      commitSuccess(target, value, cacheKey);
      fetched = { value };
    } catch (cause) {
      if (!isCurrent()) return undefined;
      if (isUnauthorizedError(cause)) owner?.markNeedsAuth();
      setError(formatRunError(cause));
      notifyError(cause, target);
    } finally {
      cleanup();
      if (controller === local) controller = undefined;
      if (activeRun === runEntry) activeRun = undefined;
      if (!disposed && reqGen === gen) setLoading(false);
    }
    if (fetched) notifySuccess(fetched.value, target);
    return fetched?.value;
  }

  function run(
    target: Scope,
    externalSignal?: AbortSignal,
    allowFresh = false,
  ): Promise<T | undefined> {
    if (disposed || externalSignal?.aborted || owner?.connection().name === "needs-auth")
      return Promise.resolve(undefined);
    if (allowFresh && activeRun && sameScope(activeRun.target, target)) return activeRun.promise;
    abortInFlight();
    const reqGen = ++gen;
    const cacheKey = options.staleCacheKey?.(target);
    const fresh = consumeFreshCache<T>(cacheKey, allowFresh);
    if (fresh !== undefined) {
      commitSuccess(target, fresh);
      notifySuccess(fresh, target);
      return Promise.resolve(fresh);
    }
    const local = new AbortController();
    controller = local;
    const onAbort = () => local.abort();
    externalSignal?.addEventListener("abort", onAbort, { once: true });
    if (!warmFromCache(target, cacheKey)) setLoading(true);
    const runEntry: { target: Scope; promise: Promise<T | undefined> } = {
      target,
      promise: Promise.resolve(undefined),
    };
    const runPromise = executeRun(target, cacheKey, allowFresh, reqGen, local, runEntry, () =>
      externalSignal?.removeEventListener("abort", onAbort),
    );
    runEntry.promise = runPromise;
    activeRun = runEntry;
    return runPromise;
  }

  onCleanup(() => {
    disposed = true;
    gen++;
    abortInFlight();
    activeRun = undefined;
  });

  let lastSourceKey: string | undefined;
  let lastObservedSourceKey: string | undefined;
  createChangeEffect(options.scope, (curScope) => {
    if (curScope !== undefined && activeRun && sameScope(activeRun.target, curScope)) {
      lastSourceKey = JSON.stringify(untrack(() => options.readSource(curScope)));
      return;
    }
    reset();
    if (curScope === undefined) {
      lastSourceKey = undefined;
      lastObservedSourceKey = undefined;
      return;
    }
    warmFromCache(curScope, options.staleCacheKey?.(curScope));
    const source = untrack(() => options.readSource(curScope));
    const sourceKey = JSON.stringify(source);
    const sameReadSource = lastSourceKey !== undefined && sourceKey === lastSourceKey;
    lastSourceKey = sourceKey;
    if (!owner || source === null || sameReadSource) void run(curScope, undefined, true);
  });

  observeKabiroRead(
    () => {
      const cur = options.scope();
      return cur !== undefined ? options.readSource(cur) : null;
    },
    (signal) => {
      if (options.shouldRefresh && !options.shouldRefresh()) return Promise.resolve();
      const cur = untrack(options.scope);
      if (cur === undefined) return Promise.resolve();
      const nextSourceKey = JSON.stringify(untrack(() => options.readSource(cur)));
      const isInitialForScope = nextSourceKey !== lastObservedSourceKey;
      lastSourceKey = nextSourceKey;
      lastObservedSourceKey = nextSourceKey;
      return run(cur, signal, isInitialForScope).then(() => undefined);
    },
  );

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
    flush();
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
      gen++;
      abortInFlight();
      activeRun = undefined;
      setLoading(false);
      setError("");
      const cur = untrack(options.scope);
      const cacheKey = cur !== undefined ? options.staleCacheKey?.(cur) : undefined;
      if (cacheKey) {
        FRESH_UNTIL.delete(cacheKey);
        IN_FLIGHT.delete(cacheKey);
      }
      if (next === undefined) {
        if (cacheKey) STALE_CACHE.delete(cacheKey);
        setEntry(undefined);
      } else if (cur !== undefined) {
        if (cacheKey) setStaleCache(cacheKey, next);
        setEntry({ scope: cur, value: next });
      }
    },
    subscribe(
      listener: (value: T, scope: Scope) => void,
      subscribeOptions?: {
        replayStale?: boolean;
        onError?: (cause: unknown, scope: Scope) => void;
      },
    ) {
      listeners.add(listener);
      const onError = subscribeOptions?.onError;
      if (onError) errorListeners.add(onError);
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
        listeners.delete(listener);
        if (onError) errorListeners.delete(onError);
      };
    },
  };
}

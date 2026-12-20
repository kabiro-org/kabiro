import {
  type Accessor,
  createContext,
  createMemo,
  createOptimistic,
  createProjection,
  createSignal,
  onCleanup,
  onSettled,
  untrack,
  useContext,
} from "solid-js";
import { createChangeEffect, shallowEqual } from "../../shared/change-effect";
import { plainErrorMessage } from "../../shared/command-error";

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
    | "system"
    | "releases"
    | "inputs"
    | "sources"
    | "personal-coding"
    | "planning"
    | "projects"
    | "usage"
    | "environments";
  resourceId: string;
};
type ReadSource = ReadScope | "inbox" | null;
type InvalidationPayload = { projectId: string; scope: string; resourceId: string };
type Observer = { matches(p: InvalidationPayload): boolean; invalidate(): void; resync(): void };

type PreloadEntry = {
  readonly expiresAt: number;
  readonly value?: unknown;
  readonly hasValue?: boolean;
  readonly promise?: Promise<unknown>;
  readonly controller?: AbortController;
};

export type PreloadTakeResult<T> =
  { readonly value: T } | { readonly promise: Promise<T>; readonly controller: AbortController };

export interface PreloadStore {
  seed<T>(key: string, value: T, freshMs?: number): void;
  has(key: string): boolean;
  preload<T>(
    key: string,
    run: (signal: AbortSignal) => Promise<T>,
    freshMs?: number,
  ): Promise<void>;
  takeSync<T>(key: string | undefined): T | undefined;
  take<T>(key: string | undefined): PreloadTakeResult<T> | undefined;
  delete(key: string): void;
  clear(): void;
}

export function createPreloadStore(): PreloadStore {
  const items = new Map<string, PreloadEntry>();
  let epoch = 0;

  const evictIfFull = () => {
    while (items.size >= 16) {
      const oldest = items.keys().next().value;
      if (oldest === undefined) break;
      items.get(oldest)?.controller?.abort();
      items.delete(oldest);
    }
  };

  return {
    seed(key, value, freshMs = 10_000) {
      items.get(key)?.controller?.abort();
      items.delete(key);
      evictIfFull();
      items.set(key, { value, hasValue: true, expiresAt: Date.now() + freshMs });
    },
    has(key) {
      const entry = items.get(key);
      if (!entry) return false;
      if (Date.now() > entry.expiresAt) {
        entry.controller?.abort();
        items.delete(key);
        return false;
      }
      return true;
    },
    preload(key, run, freshMs = 10_000) {
      if (typeof window === "undefined") return Promise.resolve();
      const existing = items.get(key);
      if (existing && Date.now() <= existing.expiresAt) return Promise.resolve();
      existing?.controller?.abort();
      items.delete(key);
      evictIfFull();
      const myEpoch = epoch;
      const controller = new AbortController();
      const promise = run(controller.signal).then(
        (value) => {
          if (myEpoch === epoch && items.get(key)?.controller === controller)
            items.set(key, { value, hasValue: true, expiresAt: Date.now() + freshMs });
          return value;
        },
        (cause) => {
          if (items.get(key)?.controller === controller) items.delete(key);
          throw cause;
        },
      );
      items.set(key, { promise, controller, expiresAt: Date.now() + freshMs });
      return promise.then(
        () => undefined,
        () => undefined,
      );
    },
    takeSync<T>(key: string | undefined): T | undefined {
      if (!key) return undefined;
      const entry = items.get(key);
      if (!entry?.hasValue) return undefined;
      items.delete(key);
      return Date.now() <= entry.expiresAt ? (entry.value as T) : undefined;
    },
    take<T>(key: string | undefined): PreloadTakeResult<T> | undefined {
      if (!key) return undefined;
      const entry = items.get(key);
      if (!entry) return undefined;
      items.delete(key);
      if (Date.now() > entry.expiresAt) {
        entry.controller?.abort();
        return undefined;
      }
      if (entry.hasValue) return { value: entry.value as T };
      if (entry.promise && entry.controller)
        return { promise: entry.promise as Promise<T>, controller: entry.controller };
      return undefined;
    },
    delete(key) {
      const entry = items.get(key);
      if (!entry) return;
      items.delete(key);
      entry.controller?.abort();
    },
    clear() {
      epoch += 1;
      for (const entry of items.values()) entry.controller?.abort();
      items.clear();
    },
  };
}

export type KabiroReadsContextValue = {
  subscribe(
    source: Accessor<ReadSource>,
    onInvalidate: () => void,
    options?: { shouldRefresh?: () => boolean },
  ): () => void;
  retry(): void;
  connection: Accessor<ReadConnectionState>;
  online: Accessor<boolean>;
  preloads: PreloadStore;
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
  const handleClosedStream = () => {
    closeStream();
    if (isOffline()) {
      options.onConnectionChange({ name: "disconnected", reason: "offline" });
      return;
    }
    const probe = new AbortController();
    authProbe?.abort();
    authProbe = probe;
    void probeSessionAuth(probe.signal).then((result) => {
      if (authProbe === probe) authProbe = undefined;
      if (!active() || probe.signal.aborted) return;
      if (result.status === "unauthenticated") {
        options.onNeedsAuth();
        return;
      }
      if (result.status === "authenticated" && result.userId)
        options.onAuthIdentity?.(result.userId);
      options.onConnectionChange({ name: "error", reason: "stream-closed" });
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
      const p = parseJsonObject(ev.data);
      if (
        !p ||
        typeof p["projectId"] !== "string" ||
        typeof p["scope"] !== "string" ||
        typeof p["resourceId"] !== "string"
      )
        return;
      const payload: InvalidationPayload = {
        projectId: p["projectId"],
        scope: p["scope"],
        resourceId: p["resourceId"],
      };
      for (const obs of options.observers) if (obs.matches(payload)) obs.invalidate();
    });
    cur.addEventListener("error", () => {
      if (!active(cur)) return;
      if (cur.readyState === EventSource.CLOSED) {
        handleClosedStream();
        return;
      }
      options.onConnectionChange(
        isOffline()
          ? { name: "disconnected", reason: "offline" }
          : { name: "error", reason: "reconnecting" },
      );
    });
  };

  const reconnectFresh = () => {
    delayMs = RECONNECT_MIN_MS;
    connect();
  };
  const reconnectOrResync = () => (open() ? options.resyncAll() : reconnectFresh());
  const wake = () => {
    if (!active() || document.hidden || isOffline() || open()) return;
    const now = Date.now();
    if (now - lastWakeAt < 500) return;
    lastWakeAt = now;
    reconnectFresh();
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
      closed = true;
      ac.abort();
      clearTimers();
      closeStream();
    },
  };
}

export function createKabiroReadsContext(options: {
  userId?: string | Accessor<string | undefined>;
  preloads?: PreloadStore;
}): KabiroReadsContextValue {
  const preloads = options.preloads ?? createPreloadStore();
  const [connection, setConnection] = createSignal<ReadConnectionState>({ name: "connecting" });
  const [online, setOnline] = createSignal(readNavigatorOnline());
  const observers = new Set<Observer>();
  let activeAuthIdentity =
    typeof options.userId === "function" ? untrack(options.userId) : options.userId;
  let needsAuth = false;
  let controls: ReturnType<typeof attachInvalidationStream> | undefined;

  const resyncAll = () => {
    if (needsAuth) return;
    for (const obs of observers) obs.resync();
  };
  const markNeedsAuth = () => {
    needsAuth = true;
    activeAuthIdentity = undefined;
    preloads.clear();
    controls?.stopForNeedsAuth();
    setConnection({ name: "needs-auth" });
  };

  onSettled(() => {
    if (typeof window === "undefined" || typeof document === "undefined") return;
    const next = attachInvalidationStream({
      observers,
      resyncAll,
      onOnlineChange: setOnline,
      onConnectionChange: setConnection,
      isNeedsAuth: () => needsAuth,
      onNeedsAuth: markNeedsAuth,
      onAuthIdentity: (userId) => {
        if (activeAuthIdentity !== undefined && activeAuthIdentity !== userId) {
          preloads.clear();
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

  const subscribe: KabiroReadsContextValue["subscribe"] = (source, onInvalidate, opts) => {
    let dirtyWhileHidden = false;
    const fire = () => {
      if (needsAuth) return;
      if (opts?.shouldRefresh && !opts.shouldRefresh()) return;
      if (typeof document !== "undefined" && document.hidden) {
        dirtyWhileHidden = true;
        return;
      }
      dirtyWhileHidden = false;
      onInvalidate();
    };
    const onVisibility = () => {
      if (!document.hidden && dirtyWhileHidden && untrack(() => Boolean(source()))) fire();
    };
    if (typeof document !== "undefined")
      document.addEventListener("visibilitychange", onVisibility);
    const reg: Observer = {
      matches: (payload) => untrack(() => matchesSource(source(), payload)),
      invalidate: fire,
      resync: () => untrack(() => Boolean(source())) && fire(),
    };
    observers.add(reg);
    const detach = () => {
      observers.delete(reg);
      if (typeof document !== "undefined")
        document.removeEventListener("visibilitychange", onVisibility);
    };
    onCleanup(detach);
    return detach;
  };

  return {
    subscribe,
    retry() {
      if (needsAuth) return;
      for (const obs of observers) obs.invalidate();
    },
    connection,
    online,
    preloads,
    markNeedsAuth,
    reconnectNow() {
      if (needsAuth) return;
      controls?.reconnectNow();
      resyncAll();
    },
  };
}

export const useKabiroReadStatus = () => useContext(KabiroReads);
export const usePreloadStore = () => useContext(KabiroReads)?.preloads;

export type PlanningQueryError = { readonly message: string; readonly retry?: () => void };
export interface PlanningQueryResult<T> {
  readonly data: Accessor<T>;
  readonly loading: Accessor<boolean>;
  readonly error: Accessor<PlanningQueryError | undefined>;
  readonly retry: () => void;
}

export function toPlanningResult<TData, TResult>(
  query: Pick<AsyncRead<TData>, "data" | "loading" | "error" | "reload">,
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

export const createKeyedListProjection = <T extends { readonly id: string }>(
  source: Accessor<readonly T[]>,
): T[] => createProjection<T[]>(() => [...source()], [], { key: "id" });

export type AsyncReadOptions<T, Scope = string> = {
  scope: Accessor<Scope | undefined>;
  readSource?: (scope: Scope) => ReadSource;
  fetch: (scope: Scope, signal?: AbortSignal) => Promise<T>;
  fallbackError: string;
  formatError?: (cause: unknown) => string;
  onSuccess?: (value: T, scope: Scope) => void;
  onError?: (cause: unknown, scope: Scope) => void;
  preloadKey?: (scope: Scope) => string | undefined;
  shouldRefresh?: () => boolean;
};

export type AsyncRead<T> = {
  data: Accessor<T | undefined>;
  pending: Accessor<boolean>;
  loading: Accessor<boolean>;
  error: Accessor<string>;
  reload: () => Promise<void>;
  mutate: (next: T | undefined) => void;
  optimistic: (next: T | undefined) => void;
};

type AsyncReadState<T, Scope> = {
  readonly scope: Scope | undefined;
  readonly value: T | undefined;
};

export function createAsyncRead<T, Scope = string>(
  options: AsyncReadOptions<T, Scope>,
): AsyncRead<T> {
  const owner = useKabiroReadStatus();
  const preloads = owner?.preloads;
  const stableScope = createMemo(options.scope, { equals: shallowEqual });
  const isNeedsAuth = createMemo(() => owner?.connection().name === "needs-auth");
  const isActive = () => stableScope() !== undefined && !isNeedsAuth();

  const initialScope = untrack(stableScope);
  const initialSeed =
    initialScope !== undefined && !untrack(isNeedsAuth) && options.preloadKey
      ? preloads?.takeSync<T>(options.preloadKey(initialScope))
      : undefined;

  const [state, setState] = createSignal<AsyncReadState<T, Scope>>(
    initialSeed !== undefined
      ? { scope: initialScope, value: initialSeed }
      : { scope: undefined, value: undefined },
  );
  const [view, setView] = createOptimistic(() => state());
  const [lastError, setLastError] = createSignal<{ scope: Scope; message: string } | undefined>(
    undefined,
  );
  const [inFlight, setInFlight] = createSignal(false);

  let disposed = false;
  let flightGen = 0;
  let activeController: AbortController | undefined;
  let skipInitialFetch = initialSeed !== undefined;

  const cancelFlight = () => {
    flightGen += 1;
    activeController?.abort();
    activeController = undefined;
    const gen = flightGen;
    void Promise.resolve().then(() => {
      if (!disposed && gen === flightGen) setInFlight(false);
    });
  };

  onCleanup(() => {
    disposed = true;
    cancelFlight();
  });

  const formatFailure = (cause: unknown) =>
    options.formatError
      ? options.formatError(cause)
      : cause instanceof Error
        ? plainErrorMessage(cause.message)
        : options.fallbackError;

  async function runFetch(target: Scope, usePreload: boolean): Promise<void> {
    if (disposed || untrack(isNeedsAuth)) return;
    cancelFlight();
    const gen = flightGen;

    let controller = new AbortController();
    let work: Promise<T>;
    const key = usePreload ? untrack(() => options.preloadKey?.(target)) : undefined;
    const handedOff = key ? preloads?.take<T>(key) : undefined;
    if (handedOff && "value" in handedOff) {
      work = Promise.resolve(handedOff.value);
    } else if (handedOff && "promise" in handedOff) {
      controller = handedOff.controller;
      work = handedOff.promise;
    } else {
      work = untrack(() => options.fetch(target, controller.signal));
    }

    activeController = controller;
    // Defer setInFlight(true) off any synchronous owned effect tick so Solid 2.0 dev mode stays clean.
    let settled = false;
    void Promise.resolve().then(() => {
      if (!disposed && !settled && gen === flightGen) setInFlight(true);
    });

    try {
      const value = await work;
      if (disposed || controller.signal.aborted || gen !== flightGen) return;
      settled = true;
      setInFlight(false);
      setLastError(undefined);
      setState({ scope: target, value });
      untrack(() => options.onSuccess?.(value, target));
    } catch (cause) {
      if (disposed || controller.signal.aborted || gen !== flightGen) return;
      settled = true;
      setInFlight(false);
      untrack(() => {
        if (isUnauthorizedError(cause)) owner?.markNeedsAuth();
        setLastError({ scope: target, message: formatFailure(cause) });
        options.onError?.(cause, target);
      });
    } finally {
      if (activeController === controller) activeController = undefined;
    }
  }

  createChangeEffect(
    () => (isNeedsAuth() ? undefined : stableScope()),
    (target) => {
      if (target === undefined) {
        cancelFlight();
        return;
      }
      if (skipInitialFetch && shallowEqual(target, initialScope)) {
        skipInitialFetch = false;
        if (options.onSuccess) {
          const gen = flightGen;
          void Promise.resolve().then(() => {
            if (!disposed && gen === flightGen && shallowEqual(untrack(stableScope), target))
              untrack(() => options.onSuccess?.(initialSeed as T, target));
          });
        }
        return;
      }
      skipInitialFetch = false;
      void runFetch(target, true);
      return () => {
        cancelFlight();
      };
    },
  );

  if (options.readSource) {
    owner?.subscribe(
      () => {
        const target = stableScope();
        return target !== undefined ? (options.readSource?.(target) ?? null) : null;
      },
      () => {
        const target = untrack(stableScope);
        if (!disposed && target !== undefined && !untrack(isNeedsAuth))
          void runFetch(target, false);
      },
      options.shouldRefresh ? { shouldRefresh: options.shouldRefresh } : undefined,
    );
  }

  const data: Accessor<T | undefined> = () => {
    const target = stableScope();
    if (target === undefined || isNeedsAuth()) return undefined;
    const current = view();
    return current.scope !== undefined && shallowEqual(current.scope, target)
      ? current.value
      : undefined;
  };

  const error: Accessor<string> = () => {
    const target = stableScope();
    if (target === undefined || isNeedsAuth()) return "";
    const err = lastError();
    return err && shallowEqual(err.scope, target) ? err.message : "";
  };

  const settled = () => {
    const target = stableScope();
    const cur = state();
    return target !== undefined && cur.scope !== undefined && shallowEqual(cur.scope, target);
  };

  const loading: Accessor<boolean> = () => isActive() && !settled() && !error();
  const pending: Accessor<boolean> = () => isActive() && (loading() || inFlight());

  return {
    data,
    pending,
    loading,
    error,
    async reload() {
      const target = untrack(stableScope);
      if (disposed || target === undefined || untrack(isNeedsAuth)) return;
      await runFetch(target, false);
    },
    mutate(next: T | undefined) {
      if (disposed) return;
      const target = untrack(stableScope);
      if (target === undefined) return;
      cancelFlight();
      setInFlight(false);
      setLastError(undefined);
      setState({ scope: target, value: next });
    },
    optimistic(next: T | undefined) {
      if (disposed) return;
      const target = untrack(stableScope);
      if (target === undefined) return;
      setView({ scope: target, value: next });
    },
  };
}

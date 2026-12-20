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
type Observer = {
  matches(p: InvalidationPayload): boolean;
  invalidate(): void;
  resync(): void;
  flushHidden(): void;
};

export type PreloadTakeResult<T> =
  { readonly value: T } | { readonly promise: Promise<T>; readonly controller: AbortController };

type PreloadEntry = {
  readonly expiresAt: number;
  readonly value?: unknown;
  readonly promise?: Promise<unknown>;
  readonly controller?: AbortController;
};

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
  clear(): void;
}

export function createPreloadStore(): PreloadStore {
  const items = new Map<string, PreloadEntry>();
  const drop = (k: string) => {
    items.get(k)?.controller?.abort();
    items.delete(k);
  };
  const put = (k: string, entry: PreloadEntry) => {
    drop(k);
    while (items.size >= 16) drop(items.keys().next().value as string);
    items.set(k, entry);
  };
  const fresh = (k: string) => {
    const e = items.get(k);
    if (!e) return undefined;
    if (Date.now() <= e.expiresAt) return e;
    drop(k);
    return undefined;
  };

  return {
    seed: (k, value, ms = 10_000) => put(k, { value, expiresAt: Date.now() + ms }),
    has: (k) => Boolean(fresh(k)),
    preload(k, run, ms = 10_000) {
      if (typeof window === "undefined" || fresh(k)) return Promise.resolve();
      const controller = new AbortController();
      const promise = run(controller.signal).then(
        (value) => {
          if (items.get(k)?.controller === controller)
            items.set(k, { value, expiresAt: Date.now() + ms });
          return value;
        },
        (cause) => {
          if (items.get(k)?.controller === controller) items.delete(k);
          throw cause;
        },
      );
      put(k, { promise, controller, expiresAt: Date.now() + ms });
      return promise.then(
        () => undefined,
        () => undefined,
      );
    },
    takeSync<T>(k: string | undefined): T | undefined {
      const e = k ? fresh(k) : undefined;
      if (!k || !e || e.promise) return undefined;
      items.delete(k);
      return e.value as T;
    },
    take<T>(k: string | undefined): PreloadTakeResult<T> | undefined {
      const e = k ? fresh(k) : undefined;
      if (!k || !e) return undefined;
      items.delete(k);
      return e.promise && e.controller
        ? { promise: e.promise as Promise<T>, controller: e.controller }
        : { value: e.value as T };
    },
    clear() {
      for (const e of items.values()) e.controller?.abort();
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

const isOnline = () => typeof navigator === "undefined" || navigator.onLine !== false;
export const browserOnline: Accessor<boolean> = () =>
  useContext(KabiroReads)?.online() ?? isOnline();

const parseJson = (raw: unknown): Record<string, unknown> | undefined => {
  if (typeof raw !== "string") return undefined;
  try {
    const p: unknown = JSON.parse(raw);
    return p && typeof p === "object" ? (p as Record<string, unknown>) : undefined;
  } catch {
    return undefined;
  }
};

export function createKabiroReadsContext(options: {
  userId?: string | Accessor<string | undefined>;
  preloads?: PreloadStore;
}): KabiroReadsContextValue {
  const preloads = options.preloads ?? createPreloadStore();
  const [connection, setConnection] = createSignal<ReadConnectionState>({ name: "connecting" });
  const [online, setOnline] = createSignal(isOnline());
  const observers = new Set<Observer>();
  let authId = typeof options.userId === "function" ? untrack(options.userId) : options.userId;
  let needsAuth = false;
  let reconnectStream: (() => void) | undefined;
  let stopStream: (() => void) | undefined;

  const resyncAll = () => {
    if (!needsAuth) for (const obs of observers) obs.resync();
  };
  const markNeedsAuth = () => {
    needsAuth = true;
    authId = undefined;
    preloads.clear();
    stopStream?.();
    setConnection({ name: "needs-auth" });
  };

  onSettled(() => {
    if (typeof window === "undefined" || typeof document === "undefined") return;
    let stream: EventSource | undefined;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let authProbe: AbortController | undefined;
    let [delayMs, closed, everConnected] = [RECONNECT_MIN_MS, false, false];

    const isOpen = () =>
      typeof EventSource !== "undefined" && stream?.readyState === EventSource.OPEN;
    const active = (s?: EventSource) => !closed && !needsAuth && (s === undefined || stream === s);
    const stop = (keepStream = false) => {
      clearTimeout(timer);
      timer = undefined;
      authProbe?.abort();
      authProbe = undefined;
      if (!keepStream) {
        stream?.close();
        stream = undefined;
      }
    };

    const connect = () => {
      if (!active() || typeof EventSource === "undefined") return;
      stop();
      setConnection({ name: "connecting" });
      const cur = new EventSource("/api/events/invalidation", { withCredentials: true });
      stream = cur;
      let [sawId, skipConnectResync] = [false, false];

      cur.addEventListener("ready", (ev) => {
        if (!active(cur)) return;
        delayMs = RECONNECT_MIN_MS;
        setConnection({ name: "connected" });
        const needsResync = everConnected && !sawId;
        if ((ev as MessageEvent).lastEventId) sawId = true;
        skipConnectResync = needsResync;
        everConnected = true;
        if (needsResync) resyncAll();
      });
      cur.addEventListener("resync", (ev) => {
        if (!active(cur)) return;
        if ((ev as MessageEvent).lastEventId) sawId = true;
        const skip =
          skipConnectResync && parseJson((ev as MessageEvent).data)?.["reason"] === "connect";
        skipConnectResync = false;
        if (!skip) resyncAll();
      });
      cur.addEventListener("invalidate", (ev) => {
        if (!active(cur) || !(ev instanceof MessageEvent)) return;
        if (ev.lastEventId) sawId = true;
        const p = parseJson(ev.data);
        if (
          !p ||
          typeof p["projectId"] !== "string" ||
          typeof p["scope"] !== "string" ||
          typeof p["resourceId"] !== "string"
        )
          return;
        const payload = {
          projectId: p["projectId"],
          scope: p["scope"],
          resourceId: p["resourceId"],
        };
        for (const obs of observers) if (obs.matches(payload)) obs.invalidate();
      });
      const scheduleRetry = () => {
        if (document.hidden || !isOnline()) return;
        const next = nextReconnectDelayMs(delayMs);
        delayMs = next.nextBaseMs;
        timer = setTimeout(connect, next.delayMs);
      };
      const applyAuthIdentity = (res: string) => {
        if (authId !== undefined && authId !== res) {
          preloads.clear();
          resyncAll();
        }
        authId = res;
      };
      cur.addEventListener("error", () => {
        if (!active(cur)) return;
        if (cur.readyState !== EventSource.CLOSED)
          return setConnection(
            isOnline()
              ? { name: "error", reason: "reconnecting" }
              : { name: "disconnected", reason: "offline" },
          );
        stop();
        if (!isOnline()) return setConnection({ name: "disconnected", reason: "offline" });
        const probe = new AbortController();
        authProbe = probe;
        void fetch("/api/auth/get-session", { credentials: "same-origin", signal: probe.signal })
          .then(async (r) => {
            if (r.status === 401 || r.status === 403) return "unauth";
            if (!r.ok) return undefined;
            const b = (await r.json()) as { user?: { id?: unknown } | null } | null;
            return !b?.user ? "unauth" : typeof b.user.id === "string" ? b.user.id : "";
          })
          .catch(() => undefined)
          .then((res) => {
            if (authProbe === probe) authProbe = undefined;
            if (!active() || probe.signal.aborted) return;
            if (res === "unauth") return markNeedsAuth();
            if (res) applyAuthIdentity(res);
            setConnection({ name: "error", reason: "stream-closed" });
            scheduleRetry();
          });
      });
    };

    const reconnectFresh = () => {
      delayMs = RECONNECT_MIN_MS;
      connect();
    };
    const ac = new AbortController();
    setOnline(isOnline());
    connect();
    window.addEventListener(
      "online",
      () => {
        setOnline(true);
        if (active() && !document.hidden) isOpen() ? resyncAll() : reconnectFresh();
      },
      { signal: ac.signal },
    );
    window.addEventListener(
      "offline",
      () => {
        setOnline(false);
        if (!active()) return;
        stop(true);
        setConnection({ name: "disconnected", reason: "offline" });
      },
      { signal: ac.signal },
    );
    document.addEventListener(
      "visibilitychange",
      () => {
        if (document.hidden) return stop(true);
        for (const obs of observers) obs.flushHidden();
        if (active() && isOnline() && !isOpen()) reconnectFresh();
      },
      { signal: ac.signal },
    );

    reconnectStream = () => active() && reconnectFresh();
    stopStream = () => stop();
    return () => {
      closed = true;
      ac.abort();
      stop();
      reconnectStream = stopStream = undefined;
    };
  });

  return {
    subscribe(source, onInvalidate, opts) {
      let dirty = false;
      const fire = () => {
        if (needsAuth || (opts?.shouldRefresh && !opts.shouldRefresh())) return;
        if (typeof document !== "undefined" && document.hidden) {
          dirty = true;
          return;
        }
        dirty = false;
        onInvalidate();
      };
      const reg: Observer = {
        matches: (p) => untrack(() => matchesSource(source(), p)),
        invalidate: fire,
        resync: () => untrack(() => Boolean(source())) && fire(),
        flushHidden: () => dirty && untrack(() => Boolean(source())) && fire(),
      };
      observers.add(reg);
      const detach = () => void observers.delete(reg);
      onCleanup(detach);
      return detach;
    },
    retry: () => {
      if (!needsAuth) for (const obs of observers) obs.invalidate();
    },
    connection,
    online,
    preloads,
    markNeedsAuth,
    reconnectNow() {
      if (needsAuth) return;
      reconnectStream?.();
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
      const v = query.data();
      return v !== undefined ? select(v) : undefined;
    },
    loading: () => !active() || query.loading() || (query.data() === undefined && !query.error()),
    error: () => {
      const msg = active() ? query.error() : "";
      return msg ? { message: msg, retry } : undefined;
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

export function createAsyncRead<T, Scope = string>(
  options: AsyncReadOptions<T, Scope>,
): AsyncRead<T> {
  const owner = useKabiroReadStatus();
  const stableScope = createMemo(options.scope, { equals: shallowEqual });
  const isNeedsAuth = createMemo(() => owner?.connection().name === "needs-auth");
  const isActive = () => stableScope() !== undefined && !isNeedsAuth();

  const initialScope = untrack(stableScope);
  const initialSeed =
    initialScope !== undefined && !untrack(isNeedsAuth) && options.preloadKey
      ? owner?.preloads.takeSync<T>(options.preloadKey(initialScope))
      : undefined;

  const [state, setState] = createSignal<{
    readonly scope: Scope | undefined;
    readonly value: T | undefined;
  }>(
    initialSeed !== undefined
      ? { scope: initialScope, value: initialSeed }
      : { scope: undefined, value: undefined },
  );
  const [view, setView] = createOptimistic(() => state());
  const [lastError, setLastError] = createSignal<{ scope: Scope; message: string } | undefined>(
    undefined,
  );
  const [inFlight, setInFlight] = createSignal(false);

  let [disposed, flightGen, skipInitial] = [false, 0, initialSeed !== undefined];
  let activeController: AbortController | undefined;

  const setFlightLater = (active: boolean, gen: number, check?: () => boolean) =>
    void Promise.resolve().then(
      () => !disposed && gen === flightGen && (!check || check()) && setInFlight(active),
    );
  const cancelFlight = () => {
    const gen = ++flightGen;
    activeController?.abort();
    activeController = undefined;
    setFlightLater(false, gen);
  };
  onCleanup(() => {
    disposed = true;
    cancelFlight();
  });

  const formatError = (cause: unknown) =>
    options.formatError
      ? options.formatError(cause)
      : cause instanceof Error
        ? plainErrorMessage(cause.message)
        : options.fallbackError;

  const startWork = (target: Scope, usePreload: boolean) => {
    const key = usePreload ? untrack(() => options.preloadKey?.(target)) : undefined;
    const handoff = key ? owner?.preloads.take<T>(key) : undefined;
    if (handoff && "promise" in handoff) return handoff;
    const controller = new AbortController();
    const promise =
      handoff && "value" in handoff
        ? Promise.resolve(handoff.value)
        : untrack(() => options.fetch(target, controller.signal));
    return { controller, promise };
  };

  async function runFetch(target: Scope, usePreload: boolean): Promise<void> {
    if (disposed || untrack(isNeedsAuth)) return;
    cancelFlight();
    const gen = flightGen;
    const { controller, promise: work } = startWork(target, usePreload);

    activeController = controller;
    let settled = false;
    setFlightLater(true, gen, () => !settled);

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
        const r = cause as { status?: unknown; code?: unknown } | null | undefined;
        if (r?.status === 401 || r?.code === "unauthenticated") owner?.markNeedsAuth();
        setLastError({ scope: target, message: formatError(cause) });
        options.onError?.(cause, target);
      });
    } finally {
      if (activeController === controller) activeController = undefined;
    }
  }

  createChangeEffect(
    () => (isNeedsAuth() ? undefined : stableScope()),
    (target) => {
      if (target === undefined) return cancelFlight();
      if (skipInitial && shallowEqual(target, initialScope)) {
        skipInitial = false;
        if (options.onSuccess) {
          const gen = flightGen;
          void Promise.resolve().then(
            () =>
              !disposed &&
              gen === flightGen &&
              shallowEqual(untrack(stableScope), target) &&
              untrack(() => options.onSuccess?.(initialSeed as T, target)),
          );
        }
        return;
      }
      skipInitial = false;
      void runFetch(target, true);
      return cancelFlight;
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

  const matches = (candidate: Scope | undefined) => {
    const target = stableScope();
    return target !== undefined && candidate !== undefined && shallowEqual(candidate, target);
  };
  const data: Accessor<T | undefined> = () =>
    isActive() && matches(view().scope) ? view().value : undefined;
  const error: Accessor<string> = () => {
    const err = lastError();
    return isActive() && err && matches(err.scope) ? err.message : "";
  };
  const loading: Accessor<boolean> = () => isActive() && !matches(state().scope) && !error();
  const pending: Accessor<boolean> = () => isActive() && (loading() || inFlight());

  return {
    data,
    pending,
    loading,
    error,
    async reload() {
      const target = untrack(stableScope);
      if (!disposed && target !== undefined && !untrack(isNeedsAuth)) await runFetch(target, false);
    },
    mutate(next) {
      const target = untrack(stableScope);
      if (disposed || target === undefined) return;
      cancelFlight();
      setInFlight(false);
      setLastError(undefined);
      setState({ scope: target, value: next });
    },
    optimistic(next) {
      const target = untrack(stableScope);
      if (!disposed && target !== undefined) setView({ scope: target, value: next });
    },
  };
}

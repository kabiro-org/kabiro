import {
  type Accessor,
  action,
  affects,
  createContext,
  createDeferred,
  createMemo,
  createOptimistic,
  createProjection,
  createSignal,
  isPending,
  onCleanup,
  onSettled,
  refresh,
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

type ReadSnap<T, Scope> = {
  readonly scope: Scope | undefined;
  readonly value: T | undefined;
  readonly error: string;
  readonly seq?: number;
  readonly cause?: unknown;
};

const isUnauth = (cause: unknown): boolean => {
  const r = cause as { status?: unknown; code?: unknown } | null | undefined;
  return r?.status === 401 || r?.code === "unauthenticated";
};

export function createAsyncRead<T, Scope = string>(
  options: AsyncReadOptions<T, Scope>,
): AsyncRead<T> {
  const owner = useKabiroReadStatus();
  const stableScope = createMemo(options.scope, { equals: shallowEqual });
  const isNeedsAuth = createMemo(() => owner?.connection().name === "needs-auth");
  let [disposed, targetEpoch, fetchSeq, handledSeq, bypassPreload] = [false, 0, 0, 0, false];
  onCleanup(() => {
    disposed = true;
  });

  const targetState = createMemo<{ scope: Scope | undefined; epoch: number }>(
    () => ({ scope: isNeedsAuth() ? undefined : stableScope(), epoch: ++targetEpoch }),
    { equals: (a, b) => shallowEqual(a.scope, b.scope) },
  );
  const empty: ReadSnap<T, Scope> = { scope: undefined, value: undefined, error: "" };
  const initTarget = untrack(targetState);
  const initSeed =
    initTarget.scope !== undefined && options.preloadKey
      ? owner?.preloads.takeSync<T>(options.preloadKey(initTarget.scope))
      : undefined;
  let skipInit = initSeed !== undefined;
  const initSnap: ReadSnap<T, Scope> =
    initSeed !== undefined
      ? { scope: initTarget.scope, value: initSeed, error: "", seq: ++fetchSeq }
      : empty;
  const [override, setOverride] = createSignal<{ epoch: number; value: T | undefined }>();

  const errSnap = (target: Scope, prev: ReadSnap<T, Scope>, cause: unknown): ReadSnap<T, Scope> => {
    const keep = !isUnauth(cause) && prev.scope !== undefined && shallowEqual(prev.scope, target);
    const error = options.formatError
      ? options.formatError(cause)
      : cause instanceof Error
        ? plainErrorMessage(cause.message)
        : options.fallbackError;
    return { scope: target, value: keep ? prev.value : undefined, error, seq: ++fetchSeq, cause };
  };

  const resource = createDeferred<ReadSnap<T, Scope>>(
    (prev = initSnap) => {
      const { scope: target, epoch } = targetState();
      const [ov, usePreload] = [override(), !bypassPreload];
      bypassPreload = false;
      if (target === undefined) return empty;
      if (ov && ov.epoch === epoch) return { scope: target, value: ov.value, error: "" };
      if (skipInit && shallowEqual(target, initTarget.scope)) {
        skipInit = false;
        return initSnap;
      }
      skipInit = false;

      const key = usePreload ? untrack(() => options.preloadKey?.(target)) : undefined;
      const handoff = key ? owner?.preloads.take<T>(key) : undefined;
      if (handoff && "value" in handoff)
        return { scope: target, value: handoff.value, error: "", seq: ++fetchSeq };

      const controller = handoff ? handoff.controller : new AbortController();
      onCleanup(() => controller.abort());
      let work: Promise<T>;
      try {
        work = handoff ? handoff.promise : untrack(() => options.fetch(target, controller.signal));
      } catch (cause) {
        return errSnap(target, prev, cause);
      }
      return work.then(
        (value): ReadSnap<T, Scope> =>
          controller.signal.aborted ? prev : { scope: target, value, error: "", seq: ++fetchSeq },
        (cause): ReadSnap<T, Scope> =>
          controller.signal.aborted ? prev : errSnap(target, prev, cause),
      );
    },
    { loadingValue: initSnap },
  );

  createChangeEffect(
    () => resource(),
    (snap) => {
      if (!snap.seq || snap.seq === handledSeq || snap.scope === undefined) return;
      handledSeq = snap.seq;
      if (!snap.error) return void options.onSuccess?.(snap.value as T, snap.scope);
      if (isUnauth(snap.cause)) owner?.markNeedsAuth();
      options.onError?.(snap.cause, snap.scope);
    },
  );

  const runReload = action(function* () {
    bypassPreload = true;
    setOverride(undefined);
    affects(resource);
    yield refresh(resource);
  });

  if (options.readSource) {
    owner?.subscribe(
      () => {
        const target = stableScope();
        return target !== undefined ? (options.readSource?.(target) ?? null) : null;
      },
      () => {
        if (disposed || untrack(targetState).scope === undefined) return;
        bypassPreload = true;
        setOverride(undefined);
        void refresh(resource);
      },
      options.shouldRefresh ? { shouldRefresh: options.shouldRefresh } : undefined,
    );
  }

  const [view, setView] = createOptimistic(() => resource());
  const matches = (candidate: Scope | undefined) => {
    const target = targetState().scope;
    return target !== undefined && candidate !== undefined && shallowEqual(candidate, target);
  };
  const isActive = () => targetState().scope !== undefined;
  const loading: Accessor<boolean> = () => isActive() && !matches(resource().scope);

  return {
    data: () => (isActive() && matches(view().scope) ? view().value : undefined),
    error: () => (isActive() && matches(resource().scope) ? resource().error : ""),
    loading,
    pending: () => isActive() && (loading() || isPending(() => resource())),
    async reload() {
      if (!disposed && untrack(targetState).scope !== undefined) await runReload();
    },
    mutate(next) {
      const cur = untrack(targetState);
      if (!disposed && cur.scope !== undefined) setOverride({ epoch: cur.epoch, value: next });
    },
    optimistic(next) {
      const cur = untrack(targetState);
      if (!disposed && cur.scope !== undefined)
        setView({ scope: cur.scope, value: next, error: "" });
    },
  };
}

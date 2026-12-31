import {
  type Accessor,
  action,
  createContext,
  createDeferred,
  createMemo,
  createOptimistic,
  createProjection,
  createSignal,
  onCleanup,
  onSettled,
  refresh,
  untrack,
  useContext,
} from "solid-js";
import { shallowEqual } from "../../shared/change-effect";
import { plainErrorMessage } from "../../shared/command-error";
import { runBounded } from "../../shared/run-bounded";

export const SYSTEM_SCOPE_PROJECT_ID = "00000000-0000-0000-0000-000000000000";
const RECONNECT_MIN_MS = 500;
const RECONNECT_MAX_MS = 15_000;

type ReadConnectionState =
  | { readonly name: "connecting" | "connected" | "needs-auth" }
  | { readonly name: "disconnected" | "error"; readonly reason: string };

export type ReadScope = {
  projectId: string;
  scope:
    | "lifecycle"
    | "workspace"
    | "ticket"
    | "conversation"
    | "review"
    | "knowledge"
    | "system"
    | "releases"
    | "inputs"
    | "agent"
    | "personal-coding"
    | "planning"
    | "projects"
    | "usage"
    | "policy"
    | "environments";
  resourceId: string;
};

type ReadSource = ReadScope | "inbox" | null;
type InvalidationPayload = { projectId: string; scope: string; resourceId: string };
type Observer = {
  matches(p: InvalidationPayload): boolean;
  invalidate(seq?: number): void;
  resync(seq?: number): Promise<void>;
  flushHidden(): void;
  clearDirty(): void;
};

export type KabiroReadsContextValue = {
  subscribe(
    source: Accessor<ReadSource>,
    onInvalidate: (seq?: number) => void,
    onResync?: (seq?: number) => Promise<void>,
  ): () => void;
  fetchShared<T>(
    key: string,
    signal: AbortSignal,
    fetch: (signal: AbortSignal) => Promise<T>,
    minSeq?: number,
  ): Promise<T>;
  bumpReadSeq(): number;
  retry(): void;
  connection: Accessor<ReadConnectionState>;
  online: Accessor<boolean>;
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
  if (current.scope === "workspace" && payload.resourceId === payload.projectId)
    return current.projectId === payload.projectId;
  return current.projectId === payload.projectId && current.resourceId === payload.resourceId;
}

const isOnline = () => typeof navigator === "undefined" || navigator.onLine !== false;
export const browserOnline: Accessor<boolean> = () =>
  useContext(KabiroReads)?.online() ?? isOnline();

const parseInvalidation = (raw: unknown): InvalidationPayload | undefined => {
  if (typeof raw !== "string") return undefined;
  try {
    const p = JSON.parse(raw) as Record<string, unknown> | null;
    if (
      p &&
      typeof p["projectId"] === "string" &&
      typeof p["scope"] === "string" &&
      typeof p["resourceId"] === "string"
    )
      return { projectId: p["projectId"], scope: p["scope"], resourceId: p["resourceId"] };
  } catch {}
  return undefined;
};

const probeSessionIdentity = (signal: AbortSignal) =>
  fetch("/api/auth/get-session", { credentials: "same-origin", signal })
    .then(async (r) => {
      if (r.status === 401 || r.status === 403) return "unauth";
      if (!r.ok) return undefined;
      const b = (await r.json()) as { user?: { id?: unknown } | null } | null;
      return !b?.user ? "unauth" : typeof b.user.id === "string" ? b.user.id : "";
    })
    .catch(() => undefined);

export function createKabiroReadsContext(
  options: { userId?: string | Accessor<string | undefined> } = {},
): KabiroReadsContextValue {
  const [connection, setConnection] = createSignal<ReadConnectionState>({ name: "connecting" });
  const [online, setOnline] = createSignal(isOnline());
  const observers = new Set<Observer>();
  let authId = typeof options.userId === "function" ? untrack(options.userId) : options.userId;
  let needsAuth = false;
  let reconnectStream: (() => boolean) | undefined;
  let stopStream: (() => void) | undefined;
  const inFlight = new Map<
    string,
    { promise: Promise<unknown>; controller: AbortController; subscribers: number; seq: number }
  >();
  let readSeq = 0;
  let resyncGen = 0;
  let resyncWork: Promise<void> | undefined;

  const resyncAll = () => {
    const seq = ++readSeq;
    const generation = ++resyncGen;
    const previous = resyncWork;
    resyncWork = (async () => {
      await previous;
      if (needsAuth || generation !== resyncGen) return;
      await runBounded([...observers], 4, (obs) => obs.resync(seq), {
        shouldStop: () => needsAuth || generation !== resyncGen,
      });
    })().catch(() => {});
  };
  onCleanup(() => {
    resyncGen++;
    for (const entry of inFlight.values()) entry.controller.abort();
    inFlight.clear();
  });
  const markNeedsAuth = () => {
    needsAuth = true;
    authId = undefined;
    stopStream?.();
    setConnection({ name: "needs-auth" });
  };

  onSettled(() => {
    if (typeof window === "undefined" || typeof document === "undefined") return;
    let stream: EventSource | undefined;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let authProbe: AbortController | undefined;
    let [delayMs, closed, everConnected] = [RECONNECT_MIN_MS, false, false];
    let forceResync = false;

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
    const handleProbeResult = (probe: AbortController, res: string | undefined) => {
      if (authProbe === probe) authProbe = undefined;
      if (!active() || probe.signal.aborted) return;
      if (res === "unauth") return markNeedsAuth();
      if (res) {
        if (authId !== undefined && authId !== res) forceResync = true;
        authId = res;
      }
      setConnection({ name: "error", reason: "stream-closed" });
      if (document.hidden || !isOnline()) return;
      const next = nextReconnectDelayMs(delayMs);
      delayMs = next.nextBaseMs;
      timer = setTimeout(connect, next.delayMs);
    };

    const connect = () => {
      if (!active() || typeof EventSource === "undefined") return;
      stop();
      setConnection({ name: "connecting" });
      const cur = new EventSource("/api/events/invalidation", { withCredentials: true });
      stream = cur;

      cur.addEventListener("ready", () => {
        if (!active(cur)) return;
        delayMs = RECONNECT_MIN_MS;
        setConnection({ name: "connected" });
        const reconnect = everConnected;
        everConnected = true;
        if (reconnect || forceResync) resyncAll();
        forceResync = false;
      });
      cur.addEventListener("invalidate", (ev) => {
        const payload =
          active(cur) && ev instanceof MessageEvent ? parseInvalidation(ev.data) : undefined;
        if (payload) {
          const seq = ++readSeq;
          for (const obs of observers) if (obs.matches(payload)) obs.invalidate(seq);
        }
      });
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
        void probeSessionIdentity(probe.signal).then((res) => handleProbeResult(probe, res));
      });
    };

    const reconnectFresh = () => {
      if (!active() || typeof EventSource === "undefined") return false;
      forceResync = true;
      delayMs = RECONNECT_MIN_MS;
      connect();
      return true;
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
        if (active() && isOnline() && !isOpen()) {
          for (const obs of observers) obs.clearDirty();
          reconnectFresh();
        } else if (isOpen()) for (const obs of observers) obs.flushHidden();
      },
      { signal: ac.signal },
    );

    reconnectStream = reconnectFresh;
    stopStream = () => stop();
    return () => {
      closed = true;
      ac.abort();
      stop();
      reconnectStream = stopStream = undefined;
    };
  });

  return {
    bumpReadSeq: () => ++readSeq,
    fetchShared<T>(
      key: string,
      signal: AbortSignal,
      fetch: (signal: AbortSignal) => Promise<T>,
      minSeq = 0,
    ) {
      let entry = inFlight.get(key);
      if (!entry || entry.seq < minSeq) {
        const controller = new AbortController();
        const promise = Promise.resolve().then(() => fetch(controller.signal));
        entry = { promise, controller, subscribers: 0, seq: Math.max(readSeq, minSeq) };
        inFlight.set(key, entry);
        const current = entry;
        void promise
          .finally(() => {
            if (inFlight.get(key) === current) inFlight.delete(key);
          })
          .catch(() => {});
      }
      entry.subscribers++;
      const current = entry;
      const detach = () => {
        current.subscribers--;
        if (current.subscribers === 0) {
          current.controller.abort();
          if (inFlight.get(key) === current) inFlight.delete(key);
        }
      };
      if (signal.aborted) detach();
      else signal.addEventListener("abort", detach, { once: true });
      return (entry.promise as Promise<T>).finally(() =>
        signal.removeEventListener("abort", detach),
      );
    },
    subscribe(source, onInvalidate, onResync) {
      let dirty = false;
      let dirtySeq = 0;
      const fire = (seq?: number) => {
        if (needsAuth) return;
        if (typeof document !== "undefined" && document.hidden) {
          dirty = true;
          dirtySeq = Math.max(dirtySeq, seq ?? readSeq);
          return;
        }
        dirty = false;
        dirtySeq = 0;
        onInvalidate(seq);
      };
      const reg: Observer = {
        matches: (p) => untrack(() => matchesSource(source(), p)),
        invalidate: (seq) => fire(seq),
        resync: async (seq) => {
          if (needsAuth || !untrack(() => Boolean(source()))) return;
          if (typeof document !== "undefined" && document.hidden) {
            dirty = true;
            dirtySeq = Math.max(dirtySeq, seq ?? readSeq);
            return;
          }
          dirty = false;
          dirtySeq = 0;
          if (onResync) await onResync(seq);
          else fire(seq);
        },
        flushHidden: () => {
          if (!dirty || !untrack(() => Boolean(source()))) return;
          const seq = dirtySeq;
          fire(seq || undefined);
        },
        clearDirty: () => {
          dirty = false;
          dirtySeq = 0;
        },
      };
      observers.add(reg);
      const detach = () => void observers.delete(reg);
      onCleanup(detach);
      return detach;
    },
    retry: () => {
      resyncAll();
    },
    connection,
    online,
    markNeedsAuth,
    reconnectNow() {
      if (needsAuth) return;
      if (!reconnectStream?.()) resyncAll();
    },
  };
}

export const useKabiroReadStatus = () => useContext(KabiroReads);

export const createKeyedListProjection = <T extends { readonly id: string }>(
  source: Accessor<readonly T[]>,
): T[] => createProjection<T[]>(() => [...source()], [], { key: "id" });

export type AsyncReadOptions<T, Scope = string> = {
  scope: Accessor<Scope | undefined>;
  readSource?: (scope: Scope) => ReadSource;
  fetch: (scope: Scope, signal?: AbortSignal) => Promise<T>;
  dedupeKey?: (scope: Scope) => string | undefined;
  fallbackError: string;
  formatError?: (cause: unknown) => string;
  onSuccess?: (value: T, scope: Scope) => void;
  onError?: (cause: unknown, scope: Scope) => void;
  initialData?: (scope: Scope) => T | undefined;
  noAbortOnInvalidate?: boolean;
};

export type AsyncRead<T> = {
  data: Accessor<T | undefined>;
  loading: Accessor<boolean>;
  error: Accessor<string>;
  reload: () => Promise<void>;
  mutate: (next: T | undefined) => void;
  optimistic: (next: T | undefined) => void;
  realtime?: boolean;
};

export const runOptimistic = <T, R>(
  cell: Pick<AsyncRead<T>, "data" | "mutate" | "optimistic">,
  preview: (cur: T) => T | undefined,
  run: () => Promise<R>,
  reconcile: (cur: T, result: R) => T,
): Promise<R> =>
  action(async function* () {
    const cur = untrack(cell.data);
    const next = cur !== undefined ? preview(cur) : undefined;
    if (next !== undefined) cell.optimistic(next);
    const result = await run();
    yield;
    const latest = untrack(cell.data);
    if (latest !== undefined) cell.mutate(reconcile(latest, result));
    return result;
  })();

type ReadSnap<T, Scope> = {
  readonly scope: Scope | undefined;
  readonly value: T | undefined;
  readonly error: string;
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
  let [disposed, initialConsumed] = [false, false];
  onCleanup(() => {
    disposed = true;
  });

  const targetState = createMemo<{ scope: Scope | undefined }>(
    () => ({ scope: isNeedsAuth() ? undefined : stableScope() }),
    { equals: (a, b) => shallowEqual(a.scope, b.scope) },
  );
  const empty: ReadSnap<T, Scope> = { scope: undefined, value: undefined, error: "" };
  const initTarget = untrack(targetState);
  const initValue =
    initTarget.scope !== undefined && options.initialData
      ? untrack(() => options.initialData?.(initTarget.scope as Scope))
      : undefined;
  const emitSuccess = (value: T, target: Scope) => {
    if (!options.onSuccess) return;
    queueMicrotask(() => {
      if (disposed || !shallowEqual(untrack(targetState).scope, target)) return;
      try {
        options.onSuccess?.(value, target);
      } catch {}
    });
  };
  const emitError = (cause: unknown, target: Scope) => {
    queueMicrotask(() => {
      if (disposed) return;
      if (isUnauth(cause)) owner?.markNeedsAuth();
      if (!shallowEqual(untrack(targetState).scope, target)) return;
      try {
        options.onError?.(cause, target);
      } catch {}
    });
  };

  if (initValue !== undefined) {
    initialConsumed = true;
    emitSuccess(initValue, initTarget.scope as Scope);
  }
  let skipInit = initValue !== undefined;
  const initSnap: ReadSnap<T, Scope> =
    initValue !== undefined ? { scope: initTarget.scope, value: initValue, error: "" } : empty;
  const [override, setOverride] = createSignal<{
    target: ReturnType<typeof targetState>;
    value: T | undefined;
  }>();

  const errSnap = (target: Scope, prev: ReadSnap<T, Scope>, cause: unknown): ReadSnap<T, Scope> => {
    emitError(cause, target);
    const keep = !isUnauth(cause) && prev.scope !== undefined && shallowEqual(prev.scope, target);
    const error = options.formatError
      ? options.formatError(cause)
      : cause instanceof Error
        ? plainErrorMessage(cause.message)
        : options.fallbackError;
    return { scope: target, value: keep ? prev.value : undefined, error };
  };

  let inFlightCount = 0;
  let refreshQueued = false;
  let queuedMinSeq = 0;
  let pendingMinSeq = 0;
  const triggerSseRefresh = (minSeq?: number) => {
    if (disposed || untrack(targetState).scope === undefined) return;
    const seq = minSeq ?? owner?.bumpReadSeq() ?? 0;
    if (options.noAbortOnInvalidate && inFlightCount > 0) {
      refreshQueued = true;
      queuedMinSeq = Math.max(queuedMinSeq, seq);
      return;
    }
    initialConsumed = true;
    pendingMinSeq = Math.max(pendingMinSeq, seq);
    setOverride(undefined);
    void refresh(resource);
  };
  const finishInFlight = () => {
    inFlightCount = Math.max(0, inFlightCount - 1);
    if (inFlightCount > 0 || !refreshQueued || disposed) return;
    refreshQueued = false;
    const seq = queuedMinSeq;
    queuedMinSeq = 0;
    queueMicrotask(() => triggerSseRefresh(seq));
  };

  const resource = createDeferred<ReadSnap<T, Scope>>(
    (prev = initSnap) => {
      const currentTarget = targetState();
      const { scope: target } = currentTarget;
      const ov = override();
      if (target === undefined) return empty;
      if (ov && ov.target === currentTarget) return { scope: target, value: ov.value, error: "" };
      if (skipInit && shallowEqual(target, initTarget.scope)) {
        skipInit = false;
        return initSnap;
      }
      skipInit = false;
      if (!initialConsumed && options.initialData) {
        const seeded = untrack(() => options.initialData?.(target));
        initialConsumed = true;
        if (seeded !== undefined) {
          emitSuccess(seeded, target);
          return { scope: target, value: seeded, error: "" };
        }
      }

      const minSeq = pendingMinSeq;
      pendingMinSeq = 0;
      const controller = new AbortController();
      onCleanup(() => controller.abort());
      inFlightCount += 1;
      let work: Promise<T>;
      try {
        work = untrack(() => {
          const key = options.dedupeKey?.(target);
          return key !== undefined && owner
            ? owner.fetchShared(
                key,
                controller.signal,
                (signal) => options.fetch(target, signal),
                minSeq,
              )
            : options.fetch(target, controller.signal);
        });
      } catch (cause) {
        finishInFlight();
        return errSnap(target, prev, cause);
      }
      return work.then(
        (value): ReadSnap<T, Scope> => {
          finishInFlight();
          if (controller.signal.aborted || disposed) return prev;
          emitSuccess(value, target);
          return { scope: target, value, error: "" };
        },
        (cause): ReadSnap<T, Scope> => {
          finishInFlight();
          if (controller.signal.aborted || disposed) {
            if (!disposed && isUnauth(cause)) emitError(cause, target);
            return prev;
          }
          return errSnap(target, prev, cause);
        },
      );
    },
    { loadingValue: initSnap },
  );

  let coalesceTimer: ReturnType<typeof setTimeout> | undefined;
  let coalesceSeq = 0;
  onCleanup(() => clearTimeout(coalesceTimer));
  const reload = async (seq?: number) => {
    clearTimeout(coalesceTimer);
    coalesceTimer = undefined;
    coalesceSeq = 0;
    refreshQueued = false;
    queuedMinSeq = 0;
    if (disposed || untrack(targetState).scope === undefined) return;
    initialConsumed = true;
    pendingMinSeq = Math.max(pendingMinSeq, seq ?? owner?.bumpReadSeq() ?? 0);
    setOverride(undefined);
    await refresh(resource);
  };
  if (options.readSource) {
    owner?.subscribe(
      () => {
        const target = stableScope();
        return target !== undefined ? (options.readSource?.(target) ?? null) : null;
      },
      (seq) => {
        if (disposed || untrack(targetState).scope === undefined) return;
        coalesceSeq = Math.max(coalesceSeq, seq ?? owner.bumpReadSeq());
        clearTimeout(coalesceTimer);
        coalesceTimer = setTimeout(() => {
          coalesceTimer = undefined;
          const nextSeq = coalesceSeq;
          coalesceSeq = 0;
          triggerSseRefresh(nextSeq);
        }, 80);
      },
      reload,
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
    realtime: Boolean(owner && options.readSource),
    data: () => (isActive() && matches(view().scope) ? view().value : undefined),
    error: () => (isActive() && matches(resource().scope) ? resource().error : ""),
    loading,
    reload,
    mutate(next) {
      const cur = untrack(targetState);
      if (!disposed && cur.scope !== undefined) setOverride({ target: cur, value: next });
    },
    optimistic(next) {
      const cur = untrack(targetState);
      if (!disposed && cur.scope !== undefined)
        setView({ scope: cur.scope, value: next, error: "" });
    },
  };
}

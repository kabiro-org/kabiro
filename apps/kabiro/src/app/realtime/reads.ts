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
import { createChangeEffect, shallowEqual } from "../../shared/change-effect";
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
  key(): string | undefined;
  active(): boolean;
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
    key?: Accessor<string | undefined>,
  ): () => void;
  fetchShared<T>(
    key: string,
    signal: AbortSignal,
    fetch: (signal: AbortSignal) => Promise<T>,
    minSeq?: number,
    source?: ReadSource,
  ): Promise<T>;
  settled<T>(key: string, touch?: boolean): { value: T; stale: boolean } | undefined;
  mutateSettled<T>(key: string, value: T | undefined, source: ReadSource): void;
  clearSettledReadCache(): void;
  sessionEpoch: Accessor<number>;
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
    {
      promise: Promise<unknown>;
      controller: AbortController;
      subscribers: number;
      seq: number;
      source: ReadSource;
      invalidatedSeq: number;
    }
  >();
  let readSeq = 0;
  let resyncGen = 0;
  let resyncWork: Promise<void> | undefined;
  const [sessionEpoch, setSessionEpoch] = createSignal(0);
  const settled = new Map<
    string,
    { value: unknown; source: ReadSource; stale: boolean; seq: number }
  >();
  const trimSettled = () => {
    const oldest = settled.keys().next().value;
    if (settled.size > 64 && oldest !== undefined) settled.delete(oldest);
  };
  const invalidateReads = (payload: InvalidationPayload) => {
    const seq = ++readSeq;
    for (const entry of settled.values()) {
      if (!matchesSource(entry.source, payload)) continue;
      entry.stale = true;
    }
    for (const entry of inFlight.values())
      if (matchesSource(entry.source, payload)) entry.invalidatedSeq = seq;
    for (const obs of observers) if (obs.matches(payload)) obs.invalidate(seq);
  };
  const clearSettledReadCache = () => {
    settled.clear();
    for (const entry of inFlight.values()) entry.controller.abort();
    inFlight.clear();
    setSessionEpoch((epoch) => epoch + 1);
  };
  if (typeof options.userId === "function") {
    const identity = options.userId;
    createChangeEffect(identity, (next) => {
      if (next === authId) return;
      clearSettledReadCache();
      authId = next;
      if (!next) markNeedsAuth();
      else {
        needsAuth = false;
        if (!reconnectStream?.()) resyncAll();
      }
    });
  }

  const resyncAll = () => {
    const seq = ++readSeq;
    for (const entry of settled.values()) entry.stale = true;
    const generation = ++resyncGen;
    const previous = resyncWork;
    resyncWork = (async () => {
      await previous;
      if (needsAuth || generation !== resyncGen) return;
      const groups = new Map<string | Observer, Observer[]>();
      for (const obs of observers) {
        if (!obs.active()) continue;
        const key = obs.key() ?? obs;
        const group = groups.get(key) ?? [];
        group.push(obs);
        groups.set(key, group);
      }
      await runBounded(
        [...groups.values()],
        4,
        async (group) => {
          await Promise.all(group.map((obs) => obs.resync(seq)));
        },
        {
          shouldStop: () => needsAuth || generation !== resyncGen,
        },
      );
    })().catch(() => {});
  };
  onCleanup(() => {
    resyncGen++;
    for (const entry of inFlight.values()) entry.controller.abort();
    inFlight.clear();
    settled.clear();
  });
  const markNeedsAuth = () => {
    clearSettledReadCache();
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
        if (authId !== undefined && authId !== res) {
          clearSettledReadCache();
          forceResync = true;
        }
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
        if (payload) invalidateReads(payload);
      });
      cur.addEventListener("error", () => {
        if (!active(cur)) return;
        for (const entry of settled.values()) entry.stale = true;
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
    sessionEpoch,
    clearSettledReadCache,
    mutateSettled(key, value, source) {
      settled.delete(key);
      if (value === undefined) return;
      settled.set(key, { value, source, stale: source === null, seq: ++readSeq });
      trimSettled();
    },
    settled<T>(key: string, touch = false) {
      const entry = settled.get(key);
      if (!entry) return undefined;
      if (touch) {
        settled.delete(key);
        settled.set(key, entry);
      }
      return { value: entry.value as T, stale: entry.stale };
    },
    bumpReadSeq: () => ++readSeq,
    fetchShared<T>(
      key: string,
      signal: AbortSignal,
      fetch: (signal: AbortSignal) => Promise<T>,
      minSeq = 0,
      source: ReadSource = null,
    ) {
      let entry = inFlight.get(key);
      if (!entry || entry.seq < minSeq) {
        const controller = new AbortController();
        const promise = Promise.resolve().then(() => fetch(controller.signal));
        entry = {
          promise,
          controller,
          subscribers: 0,
          seq: Math.max(readSeq, minSeq),
          source,
          invalidatedSeq: 0,
        };
        inFlight.set(key, entry);
        const current = entry;
        const epoch = untrack(sessionEpoch);
        void promise
          .then((value) => {
            if (controller.signal.aborted || epoch !== untrack(sessionEpoch)) return;
            const previous = settled.get(key);
            if (previous && previous.seq > current.seq) return;
            settled.delete(key);
            settled.set(key, {
              value,
              source,
              seq: current.seq,
              stale: source === null || current.invalidatedSeq > current.seq,
            });
            trimSettled();
          })
          .catch(() => {});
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
    subscribe(source, onInvalidate, onResync, key) {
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
        key: () => key && untrack(key),
        active: () => untrack(() => Boolean(source())),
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
  readonly epoch: number;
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
  const reloadControllers = new Set<AbortController>();
  onCleanup(() => {
    disposed = true;
    for (const controller of reloadControllers) controller.abort();
    reloadControllers.clear();
  });

  const targetState = createMemo<{ scope: Scope | undefined; epoch: number }>(
    () => ({ scope: isNeedsAuth() ? undefined : stableScope(), epoch: owner?.sessionEpoch() ?? 0 }),
    { equals: (a, b) => a.epoch === b.epoch && shallowEqual(a.scope, b.scope) },
  );
  const empty: ReadSnap<T, Scope> = { scope: undefined, value: undefined, error: "", epoch: -1 };
  const initTarget = untrack(targetState);
  const initialCache =
    initTarget.scope !== undefined
      ? owner?.settled<T>(options.dedupeKey?.(initTarget.scope) ?? "", true)
      : undefined;
  const initValue =
    initTarget.scope !== undefined && options.initialData
      ? untrack(() => options.initialData?.(initTarget.scope as Scope))
      : undefined;
  let successSeq = 0;
  const emitSuccess = (value: T, target: Scope) => {
    if (!options.onSuccess) return;
    const seq = ++successSeq;
    const activation = untrack(targetState);
    queueMicrotask(() => {
      if (
        disposed ||
        seq !== successSeq ||
        activation !== untrack(targetState) ||
        !shallowEqual(activation.scope, target)
      )
        return;
      try {
        options.onSuccess?.(value, target);
      } catch {}
    });
  };
  const emitError = (cause: unknown, target: Scope, epoch: number) => {
    queueMicrotask(() => {
      if (disposed || epoch !== untrack(targetState).epoch) return;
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
    initValue !== undefined || initialCache
      ? {
          scope: initTarget.scope,
          value: initValue ?? initialCache?.value,
          error: "",
          epoch: initTarget.epoch,
        }
      : empty;
  const [override, setOverride] = createSignal<{
    target: ReturnType<typeof targetState>;
    value: T | undefined;
    error: string;
  }>();

  const errSnap = (target: Scope, prev: ReadSnap<T, Scope>, cause: unknown): ReadSnap<T, Scope> => {
    emitError(cause, target, untrack(targetState).epoch);
    const keep = !isUnauth(cause) && prev.scope !== undefined && shallowEqual(prev.scope, target);
    const error = options.formatError
      ? options.formatError(cause)
      : cause instanceof Error
        ? plainErrorMessage(cause.message)
        : options.fallbackError;
    return {
      scope: target,
      value: keep && prev.epoch === untrack(targetState).epoch ? prev.value : undefined,
      error,
      epoch: untrack(targetState).epoch,
    };
  };

  let inFlightCount = 0;
  let refreshQueued = false;
  let queuedMinSeq = 0;
  let pendingMinSeq = 0;
  let requestSeq = 0;
  let queuedTarget: ReturnType<typeof targetState> | undefined;
  let queuedWaiters: (() => void)[] = [];
  const triggerSseRefresh = (minSeq?: number) => {
    if (disposed || untrack(targetState).scope === undefined) return Promise.resolve();
    const seq = minSeq ?? owner?.bumpReadSeq() ?? 0;
    if (inFlightCount > 0) {
      refreshQueued = true;
      queuedTarget = untrack(targetState);
      queuedMinSeq = Math.max(queuedMinSeq, seq);
      return new Promise<void>((resolve) => queuedWaiters.push(resolve));
    }
    initialConsumed = true;
    pendingMinSeq = Math.max(pendingMinSeq, seq);
    setOverride(undefined);
    return refresh(resource);
  };
  const finishInFlight = () => {
    inFlightCount = Math.max(0, inFlightCount - 1);
    if (inFlightCount > 0 || !refreshQueued || disposed) return;
    refreshQueued = false;
    const seq = queuedMinSeq;
    const target = queuedTarget;
    const waiters = queuedWaiters;
    queuedWaiters = [];
    queuedMinSeq = 0;
    queueMicrotask(() => {
      const work = target === untrack(targetState) ? triggerSseRefresh(seq) : Promise.resolve();
      void work.finally(() => {
        for (const resolve of waiters) resolve();
      });
    });
  };

  const reuseSettled = (
    key: string | undefined,
    target: Scope,
    prev: ReadSnap<T, Scope>,
    minSeq: number,
    epoch: number,
  ): ReadSnap<T, Scope> | undefined => {
    const cached = key !== undefined ? owner?.settled<T>(key, true) : undefined;
    if (!cached || minSeq !== 0) return undefined;
    if (!shallowEqual(prev.scope, target)) emitSuccess(cached.value, target);
    return cached.stale ? undefined : { scope: target, value: cached.value, error: "", epoch };
  };
  const fetchValue = (target: Scope, controller: AbortController, minSeq: number) =>
    untrack(() => {
      const key = options.dedupeKey?.(target);
      return key !== undefined && owner
        ? owner.fetchShared(
            key,
            controller.signal,
            (signal) => options.fetch(target, signal),
            minSeq,
            options.readSource?.(target) ?? null,
          )
        : options.fetch(target, controller.signal);
    });
  const resource = createDeferred<ReadSnap<T, Scope>>(
    (prev = initSnap) => {
      const currentTarget = targetState();
      const { scope: target } = currentTarget;
      const ov = override();
      if (target === undefined) return empty;
      if (ov && ov.target === currentTarget)
        return { scope: target, value: ov.value, error: ov.error, epoch: currentTarget.epoch };
      if (
        skipInit &&
        currentTarget.epoch === initTarget.epoch &&
        shallowEqual(target, initTarget.scope)
      ) {
        skipInit = false;
        return initSnap;
      }
      skipInit = false;
      if (!initialConsumed && currentTarget.epoch === initTarget.epoch && options.initialData) {
        const seeded = untrack(() => options.initialData?.(target));
        initialConsumed = true;
        if (seeded !== undefined) {
          emitSuccess(seeded, target);
          return { scope: target, value: seeded, error: "", epoch: currentTarget.epoch };
        }
      }

      const minSeq = pendingMinSeq;
      pendingMinSeq = 0;
      const key = untrack(() => options.dedupeKey?.(target));
      const cached = reuseSettled(key, target, prev, minSeq, currentTarget.epoch);
      if (cached) return cached;
      const controller = new AbortController();
      const seq = ++requestSeq;
      inFlightCount += 1;
      let finished = false;
      const finish = () => {
        if (finished) return;
        finished = true;
        finishInFlight();
      };
      onCleanup(() => {
        controller.abort();
        finish();
      });
      let work: Promise<T>;
      try {
        work = fetchValue(target, controller, minSeq);
      } catch (cause) {
        finish();
        return errSnap(target, prev, cause);
      }
      return work.then(
        (value): ReadSnap<T, Scope> => {
          finish();
          if (
            controller.signal.aborted ||
            disposed ||
            seq !== requestSeq ||
            currentTarget !== untrack(targetState)
          )
            return prev;
          emitSuccess(value, target);
          return { scope: target, value, error: "", epoch: currentTarget.epoch };
        },
        (cause): ReadSnap<T, Scope> => {
          finish();
          if (controller.signal.aborted || disposed) {
            if (!disposed && isUnauth(cause)) emitError(cause, target, currentTarget.epoch);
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
    for (const resolve of queuedWaiters.splice(0)) resolve();
    const target = untrack(targetState);
    if (disposed || target.scope === undefined) return;
    initialConsumed = true;
    const minSeq = seq ?? owner?.bumpReadSeq() ?? 0;
    const request = ++requestSeq;
    const controller = new AbortController();
    reloadControllers.add(controller);
    try {
      const value = await fetchValue(target.scope, controller, minSeq);
      if (
        disposed ||
        controller.signal.aborted ||
        target !== untrack(targetState) ||
        request !== requestSeq
      )
        return;
      emitSuccess(value, target.scope);
      setOverride({ target, value, error: "" });
    } catch (cause) {
      if (disposed || controller.signal.aborted || target.epoch !== untrack(targetState).epoch)
        return;
      if (isUnauth(cause)) emitError(cause, target.scope, target.epoch);
      if (target !== untrack(targetState) || request !== requestSeq) return;
      const snap = errSnap(target.scope, untrack(resource), cause);
      setOverride({ target, value: snap.value, error: snap.error });
    } finally {
      reloadControllers.delete(controller);
    }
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
        }, 32);
      },
      async (seq) => {
        clearTimeout(coalesceTimer);
        coalesceTimer = undefined;
        coalesceSeq = 0;
        await triggerSseRefresh(seq);
      },
      () => {
        const target = stableScope();
        return target !== undefined ? options.dedupeKey?.(target) : undefined;
      },
    );
  }

  const [view, setView] = createOptimistic(() => resource());
  const matches = (candidate: ReadSnap<T, Scope>) => {
    const target = targetState();
    return (
      target.epoch === candidate.epoch &&
      target.scope !== undefined &&
      candidate.scope !== undefined &&
      shallowEqual(candidate.scope, target.scope)
    );
  };
  const isActive = () => targetState().scope !== undefined;
  const cachedView = () => {
    const target = targetState().scope;
    const key = target !== undefined ? options.dedupeKey?.(target) : undefined;
    return key !== undefined ? owner?.settled<T>(key) : undefined;
  };
  const loading: Accessor<boolean> = () => isActive() && !matches(resource()) && !cachedView();

  return {
    realtime: Boolean(owner && options.readSource),
    data: () => (isActive() ? (matches(view()) ? view().value : cachedView()?.value) : undefined),
    error: () => (isActive() && matches(resource()) ? resource().error : ""),
    loading,
    reload,
    mutate(next) {
      successSeq++;
      requestSeq++;
      const cur = untrack(targetState);
      if (!disposed && cur.scope !== undefined) {
        const key = options.dedupeKey?.(cur.scope);
        if (key !== undefined)
          owner?.mutateSettled(key, next, options.readSource?.(cur.scope) ?? null);
        setOverride({ target: cur, value: next, error: "" });
      }
    },
    optimistic(next) {
      successSeq++;
      const cur = untrack(targetState);
      if (!disposed && cur.scope !== undefined)
        setView({ scope: cur.scope, value: next, error: "", epoch: cur.epoch });
    },
  };
}

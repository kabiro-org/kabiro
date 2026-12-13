import {
  type Accessor,
  createEffect,
  createSignal,
  createStore,
  onCleanup,
  reconcile,
  snapshot,
  untrack,
} from "solid-js";
import type {
  PlanningKnowledgeOutlineSnapshot,
  PlanningKnowledgePage,
  PlanningKnowledgePageOutline,
  PlanningTicket,
} from "../../planning/board/contracts";
import { plainErrorFor } from "../../shared/command-error";
import type { PlanningKnowledgeMutatorDeps } from "./planning-knowledge-mutators";
import type { PlanningQueryError } from "./planning-state";
import {
  isAbortError,
  isUnauthenticated,
  type PlanningKnowledgePageQueryParams,
  type PlanningQueryResult,
  type PlanningQueryStatus,
  type PlanningTransport,
  PRELOAD_FRESH_MS,
  planningRowKey,
} from "./planning-types";
import { observeKabiroRead, type ReadScope } from "./reads";

export interface PlanningSliceRuntime {
  readonly transport: () => PlanningTransport;
  readonly isDisposed: () => boolean;
  readonly identityEpoch: () => number;
  readonly authFailed: Accessor<boolean>;
  readonly onUnauthorized: () => void;
}

type AbortableSliceChangeControls = {
  readonly observed: boolean;
  readonly cancelIfKeyDiffers: (nextKey: string) => void;
  readonly setStatus: (value: PlanningQueryStatus) => void;
  readonly markRefreshing: () => void;
  readonly setError: (value: PlanningQueryError | undefined) => void;
  readonly refresh: () => void;
};

export function createMutationGate(onFlushPending: (projectId: string) => void) {
  const active = new Map<string, number>();
  const epochs = new Map<string, number>();
  const pendingRefresh = new Set<string>();

  return {
    epoch(projectId: string): number {
      return epochs.get(projectId) ?? 0;
    },
    deferIfStale(projectId: string, startEpoch: number): boolean {
      if ((active.get(projectId) ?? 0) > 0 || (epochs.get(projectId) ?? 0) !== startEpoch) {
        pendingRefresh.add(projectId);
        return true;
      }
      return false;
    },
    requestRefresh(projectId: string) {
      pendingRefresh.add(projectId);
    },
    begin(projectId: string) {
      active.set(projectId, (active.get(projectId) ?? 0) + 1);
      epochs.set(projectId, (epochs.get(projectId) ?? 0) + 1);
    },
    finish(projectId: string) {
      const nextCount = Math.max(0, (active.get(projectId) ?? 1) - 1);
      if (nextCount === 0) active.delete(projectId);
      else active.set(projectId, nextCount);
      epochs.set(projectId, (epochs.get(projectId) ?? 0) + 1);
      if (nextCount === 0 && pendingRefresh.delete(projectId)) {
        onFlushPending(projectId);
      }
    },
    clear() {
      active.clear();
      epochs.clear();
      pendingRefresh.clear();
    },
  };
}

export function createSpeculativePreload<TData>(options: {
  readonly runtime: PlanningSliceRuntime;
  readonly cache: Map<string, { snapshot: TData; updatedAt: number }>;
  readonly fetch: (projectId: string) => Promise<TData>;
}) {
  const inFlight = new Set<string>();
  return {
    preload(projectId: string) {
      if (!projectId || options.runtime.isDisposed() || untrack(options.runtime.authFailed)) return;
      if (inFlight.has(projectId)) return;
      const cached = options.cache.get(projectId);
      if (cached && Date.now() - cached.updatedAt < PRELOAD_FRESH_MS) return;
      const epoch = options.runtime.identityEpoch();
      inFlight.add(projectId);
      void options
        .fetch(projectId)
        .then((data) => {
          if (
            options.runtime.isDisposed() ||
            epoch !== options.runtime.identityEpoch() ||
            untrack(options.runtime.authFailed)
          ) {
            return;
          }
          options.cache.set(projectId, { snapshot: data, updatedAt: Date.now() });
        })
        .catch(() => {
          // Preloads are speculative and stay silent on failure.
        })
        .finally(() => {
          inFlight.delete(projectId);
        });
    },
    clear() {
      inFlight.clear();
    },
  };
}

export function createAbortableSlice<TParams, TData, TContext = undefined>(options: {
  readonly runtime: PlanningSliceRuntime;
  readonly initialParams?: Accessor<TParams | null>;
  readonly keyOf: (params: TParams) => string;
  readonly cloneParams: (params: TParams) => TParams;
  readonly readSource: (params: TParams) => ReadScope;
  readonly beforeFetch?: (params: TParams) => TContext;
  readonly fetch: (params: TParams, signal: AbortSignal) => Promise<TData>;
  readonly onData: (params: TParams, data: TData, context: TContext) => boolean;
  readonly onClear: () => void;
  readonly onParamsChange: (
    previous: TParams | null,
    target: TParams,
    controls: AbortableSliceChangeControls,
  ) => void;
}) {
  const { runtime } = options;
  const [paramsRef, setParamsRef] = createSignal<
    { readonly read: Accessor<TParams | null> } | undefined
  >(options.initialParams ? { read: options.initialParams } : undefined);
  const activeParams = () => (runtime.authFailed() ? null : (paramsRef()?.read() ?? null));
  const [status, setStatus] = createSignal<PlanningQueryStatus>("loading");
  const [error, setError] = createSignal<PlanningQueryError | undefined>(undefined);
  let fetchSeq = 0;
  let abort: AbortController | undefined;
  let abortKey: string | undefined;

  function cancelInFlight(nextKey?: string) {
    if (nextKey !== undefined && abortKey === nextKey) return;
    abort?.abort();
    abort = undefined;
    abortKey = undefined;
  }

  async function refresh(signal?: AbortSignal) {
    const target = untrack(activeParams);
    if (!target || runtime.isDisposed() || untrack(runtime.authFailed)) return;
    const targetKey = options.keyOf(target);
    const epoch = runtime.identityEpoch();
    const seq = ++fetchSeq;
    const context = options.beforeFetch?.(target) as TContext;

    abort?.abort();
    const controller = new AbortController();
    abort = controller;
    abortKey = targetKey;
    const onExternalAbort = () => controller.abort();
    signal?.addEventListener("abort", onExternalAbort, { once: true });

    try {
      const data = await options.fetch(target, controller.signal);
      const current = untrack(activeParams);
      if (
        runtime.isDisposed() ||
        epoch !== runtime.identityEpoch() ||
        seq !== fetchSeq ||
        untrack(runtime.authFailed) ||
        !current ||
        options.keyOf(current) !== targetKey
      ) {
        return;
      }
      if (options.onData(target, data, context) === false) return;
      setStatus("ready");
      setError(undefined);
    } catch (cause) {
      if (
        isAbortError(cause, controller.signal) ||
        runtime.isDisposed() ||
        epoch !== runtime.identityEpoch()
      ) {
        return;
      }
      if (isUnauthenticated(cause)) {
        runtime.onUnauthorized();
        return;
      }
      setError({
        message: plainErrorFor(cause),
        retry: () => void refresh().catch(() => {}),
      });
      throw cause;
    } finally {
      signal?.removeEventListener("abort", onExternalAbort);
      if (abort === controller) {
        abort = undefined;
        abortKey = undefined;
      }
    }
  }

  const retry = () => void refresh().catch(() => {});
  const markRefreshing = () => setStatus((prev) => (prev === "loading" ? "loading" : "refreshing"));

  let observed = false;
  let prevParams: TParams | null = null;
  createEffect(activeParams, (target) => {
    const previous = prevParams;
    prevParams = target ? options.cloneParams(target) : null;
    if (!target) {
      cancelInFlight();
      options.onClear();
      setStatus("loading");
      setError(undefined);
      return;
    }
    options.onParamsChange(previous, target, {
      observed,
      cancelIfKeyDiffers: (nextKey) => cancelInFlight(nextKey),
      setStatus,
      markRefreshing,
      setError,
      refresh: retry,
    });
  });

  observed = observeKabiroRead(
    () => {
      const target = activeParams();
      return target ? options.readSource(target) : null;
    },
    (signal) => refresh(signal),
  );

  function bindParams(params: Accessor<TParams | null>) {
    const ref = { read: params };
    setParamsRef(ref);
    onCleanup(() => {
      if (untrack(paramsRef) === ref) setParamsRef(undefined);
    });
  }

  function result<TResult>(readData: () => TResult): PlanningQueryResult<TResult | undefined> {
    const isActive = () => Boolean(activeParams());
    return {
      data: () => (isActive() && status() !== "loading" ? readData() : undefined),
      loading: () => !isActive() || status() !== "ready",
      error: () => (isActive() ? error() : undefined),
      retry,
    };
  }

  return {
    activeParams,
    bindParams,
    result,
    bind<TResult>(
      params: Accessor<TParams | null>,
      readData: () => TResult,
    ): PlanningQueryResult<TResult | undefined> {
      bindParams(params);
      return result(readData);
    },
    refreshIfActive() {
      if (untrack(activeParams)) retry();
    },
    reset() {
      cancelInFlight();
      options.onClear();
      setStatus("loading");
      setError(undefined);
    },
  };
}

export function createTicketListSlice<TParams extends { readonly projectId: string }>(options: {
  readonly runtime: PlanningSliceRuntime;
  readonly fetch: (params: TParams, signal: AbortSignal) => Promise<{ tickets: PlanningTicket[] }>;
  readonly paramsChanged: (previous: TParams, next: TParams) => boolean;
}) {
  const [store, setStore] = createStore<{ tickets: PlanningTicket[] }>({ tickets: [] });
  const clearStore = () => setStore(reconcile({ tickets: [] }, planningRowKey));

  const slice = createAbortableSlice<TParams, { tickets: PlanningTicket[] }>({
    runtime: options.runtime,
    keyOf: (target) => target.projectId,
    cloneParams: (target) => ({ ...target }),
    readSource: (target) => ({
      projectId: target.projectId,
      scope: "planning",
      resourceId: target.projectId,
    }),
    fetch: options.fetch,
    onData: (_target, data) => {
      setStore(reconcile(data, planningRowKey));
      return true;
    },
    onClear: clearStore,
    onParamsChange: (previous, target, controls) => {
      if (previous?.projectId !== target.projectId) {
        controls.cancelIfKeyDiffers(target.projectId);
        clearStore();
        controls.setStatus("loading");
        controls.setError(undefined);
        if (!controls.observed) controls.refresh();
        return;
      }
      if (previous && options.paramsChanged(previous, target)) {
        controls.markRefreshing();
        controls.setError(undefined);
        controls.refresh();
      }
    },
  });

  return {
    useSlice(params: Accessor<TParams | null>): PlanningQueryResult<PlanningTicket[] | undefined> {
      return slice.bind(params, () => store.tickets);
    },
    refreshIfActive: slice.refreshIfActive,
    reset: slice.reset,
  };
}

export function createKnowledgeSlices(runtime: PlanningSliceRuntime) {
  const [outlineStore, setOutlineStore] = createStore<PlanningKnowledgeOutlineSnapshot>({
    pages: [],
  });
  const [pageStore, setPageStore] = createStore<{ page: PlanningKnowledgePage | undefined }>({
    page: undefined,
  });

  const outlineCache = new Map<
    string,
    { snapshot: PlanningKnowledgeOutlineSnapshot; updatedAt: number }
  >();
  const pageCache = new Map<string, PlanningKnowledgePage>();

  const mutationGate = createMutationGate((projectId) => {
    if (untrack(outlineSlice.activeParams) === projectId) outlineSlice.refreshIfActive();
    if (untrack(pageSlice.activeParams)?.projectId === projectId) pageSlice.refreshIfActive();
  });

  const outlineSlice = createAbortableSlice<string, PlanningKnowledgeOutlineSnapshot, number>({
    runtime,
    keyOf: (projectId) => projectId,
    cloneParams: (projectId) => projectId,
    readSource: (projectId) => ({ projectId, scope: "knowledge", resourceId: projectId }),
    beforeFetch: (projectId) => mutationGate.epoch(projectId),
    fetch: (projectId, signal) => runtime.transport().listKnowledgeOutline(projectId, signal),
    onData: (projectId, data, startEpoch) => {
      if (mutationGate.deferIfStale(projectId, startEpoch)) return false;
      setOutlineStore(reconcile(data, planningRowKey));
      outlineCache.set(projectId, { snapshot: data, updatedAt: Date.now() });
      return true;
    },
    onClear: () => setOutlineStore(reconcile({ pages: [] }, planningRowKey)),
    onParamsChange: (previous, projectId, controls) => {
      if (previous === projectId) return;
      controls.cancelIfKeyDiffers(projectId);
      controls.setError(undefined);
      const cached = outlineCache.get(projectId);
      if (cached) {
        setOutlineStore(reconcile(cached.snapshot, planningRowKey));
        controls.setStatus("refreshing");
      } else {
        setOutlineStore(reconcile({ pages: [] }, planningRowKey));
        controls.setStatus("loading");
      }
      if (!controls.observed) controls.refresh();
    },
  });

  const pageSlice = createAbortableSlice<
    PlanningKnowledgePageQueryParams,
    PlanningKnowledgePage | null,
    number
  >({
    runtime,
    keyOf: (target) => `${target.projectId}:${target.pageId}`,
    cloneParams: (target) => ({ ...target }),
    readSource: (target) => ({
      projectId: target.projectId,
      scope: "knowledge",
      resourceId: target.projectId,
    }),
    beforeFetch: (target) => mutationGate.epoch(target.projectId),
    fetch: (target, signal) =>
      runtime.transport().getKnowledgePage(target.projectId, target.pageId, signal),
    onData: (target, data, startEpoch) => {
      if (mutationGate.deferIfStale(target.projectId, startEpoch)) return false;
      const cacheKey = `${target.projectId}:${target.pageId}`;
      if (data) {
        pageCache.set(cacheKey, data);
        setPageStore((draft) => {
          draft.page = data;
        });
      } else {
        pageCache.delete(cacheKey);
        setPageStore((draft) => {
          draft.page = undefined;
        });
      }
      return true;
    },
    onClear: () =>
      setPageStore((draft) => {
        draft.page = undefined;
      }),
    onParamsChange: (previous, target, controls) => {
      const projectChanged = previous?.projectId !== target.projectId;
      const pageChanged = previous?.pageId !== target.pageId;
      if (!projectChanged && !pageChanged) return;
      const nextKey = `${target.projectId}:${target.pageId}`;
      controls.cancelIfKeyDiffers(nextKey);
      const cached = pageCache.get(nextKey);
      setPageStore((draft) => {
        draft.page = cached;
      });
      controls.setStatus(cached ? "refreshing" : "loading");
      controls.setError(undefined);
      // When only pageId changes within the same project, observeKabiroRead's
      // source scope did not change so we fetch the newly selected page directly.
      if (!controls.observed || !projectChanged) controls.refresh();
    },
  });

  const outlinePreload = createSpeculativePreload({
    runtime,
    cache: outlineCache,
    fetch: (projectId) => runtime.transport().listKnowledgeOutline(projectId),
  });

  function persistCurrentOutlineSnapshot(projectId: string) {
    if (untrack(outlineSlice.activeParams) !== projectId) return;
    const data = structuredClone(snapshot(outlineStore));
    outlineCache.set(projectId, { snapshot: data, updatedAt: Date.now() });
  }

  const mutatorDeps: PlanningKnowledgeMutatorDeps = {
    transport: runtime.transport,
    onUnauthorized: runtime.onUnauthorized,
    outlineStore,
    setOutlineStore,
    pageStore,
    setPageStore,
    activeOutlineProjectId: outlineSlice.activeParams,
    pageCache,
    requestKnowledgeRefresh: mutationGate.requestRefresh,
    persistCurrentOutlineSnapshot,
    beginKnowledgeMutation: mutationGate.begin,
    finishKnowledgeMutation: mutationGate.finish,
  };

  return {
    useKnowledgeOutline(
      projectId: Accessor<string | null>,
    ): PlanningQueryResult<PlanningKnowledgePageOutline[] | undefined> {
      return outlineSlice.bind(projectId, () => outlineStore.pages);
    },

    useKnowledgePage(
      params: Accessor<PlanningKnowledgePageQueryParams | null>,
    ): PlanningQueryResult<PlanningKnowledgePage | undefined> {
      return pageSlice.bind(params, () => pageStore.page);
    },

    preloadKnowledgeOutline: outlinePreload.preload,
    mutatorDeps,

    refreshIfActive() {
      outlineSlice.refreshIfActive();
      pageSlice.refreshIfActive();
    },

    reset() {
      outlineCache.clear();
      outlinePreload.clear();
      mutationGate.clear();
      pageCache.clear();
      outlineSlice.reset();
      pageSlice.reset();
    },
  };
}

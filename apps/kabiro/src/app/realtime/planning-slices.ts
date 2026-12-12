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
import type { PlanningLocalCache } from "./planning-cache-idb";
import type { PlanningKnowledgeMutatorDeps } from "./planning-knowledge-mutators";
import type { PlanningQueryCompleteness, PlanningQueryError } from "./planning-state";
import {
  isAbortError,
  isUnauthenticated,
  PRELOAD_FRESH_MS,
  type PlanningKnowledgePageQueryParams,
  type PlanningQueryResult,
  type PlanningTransport,
  planningRowKey,
} from "./planning-types";
import { observeKabiroRead, type ReadScope } from "./reads";

export interface PlanningSliceRuntime {
  readonly transport: () => PlanningTransport;
  readonly localCache: () => PlanningLocalCache;
  readonly isDisposed: () => boolean;
  readonly identityEpoch: () => number;
  readonly authFailed: Accessor<boolean>;
  readonly onUnauthorized: () => void;
}

type AbortableSliceChangeControls = {
  readonly observed: boolean;
  readonly cancelIfKeyDiffers: (nextKey: string) => void;
  readonly setHydrated: (value: boolean) => void;
  readonly setCompleteness: (value: PlanningQueryCompleteness) => void;
  readonly setError: (value: PlanningQueryError | undefined) => void;
  readonly refresh: () => void;
};

function createAbortableSlice<TParams, TData, TContext = undefined>(options: {
  readonly runtime: PlanningSliceRuntime;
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
  >(undefined);
  const activeParams = () => (runtime.authFailed() ? null : (paramsRef()?.read() ?? null));
  const [hydrated, setHydrated] = createSignal(false);
  const [completeness, setCompleteness] = createSignal<PlanningQueryCompleteness>("unknown");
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
      setHydrated(true);
      setCompleteness("complete");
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

  let observed = false;
  let prevParams: TParams | null = null;
  createEffect(activeParams, (target) => {
    const previous = prevParams;
    prevParams = target ? options.cloneParams(target) : null;
    if (!target) {
      cancelInFlight();
      options.onClear();
      setHydrated(false);
      setCompleteness("unknown");
      setError(undefined);
      return;
    }
    options.onParamsChange(previous, target, {
      observed,
      cancelIfKeyDiffers: (nextKey) => cancelInFlight(nextKey),
      setHydrated,
      setCompleteness,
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

  return {
    activeParams,
    hydrated,
    completeness,
    bind<TResult>(
      params: Accessor<TParams | null>,
      readData: () => TResult,
    ): PlanningQueryResult<TResult | undefined> {
      const ref = { read: params };
      setParamsRef(ref);
      onCleanup(() => {
        if (untrack(paramsRef) === ref) setParamsRef(undefined);
      });
      const isActive = () => Boolean(activeParams());
      return {
        data: () => (isActive() ? readData() : undefined),
        completeness: () => (isActive() ? completeness() : "unknown"),
        error: () => (isActive() ? error() : undefined),
        retry,
      };
    },
    refreshIfActive() {
      if (untrack(activeParams)) retry();
    },
    reset() {
      cancelInFlight();
      options.onClear();
      setHydrated(false);
      setCompleteness("unknown");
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
        controls.setHydrated(false);
        controls.setCompleteness("unknown");
        controls.setError(undefined);
        if (!controls.observed) controls.refresh();
        return;
      }
      if (previous && options.paramsChanged(previous, target)) {
        controls.setCompleteness("unknown");
        controls.setError(undefined);
        controls.refresh();
      }
    },
  });

  return {
    useSlice(params: Accessor<TParams | null>): PlanningQueryResult<PlanningTicket[] | undefined> {
      return slice.bind(params, () => (slice.hydrated() ? store.tickets : undefined));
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
  const preloadOutlineInFlight = new Set<string>();
  const activeKnowledgeMutations = new Map<string, number>();
  const knowledgeMutationEpoch = new Map<string, number>();
  const pendingKnowledgeRefresh = new Set<string>();
  const pageCache = new Map<string, PlanningKnowledgePage>();

  const hasPendingMutation = (projectId: string, startMutationEpoch: number) => {
    if (
      (activeKnowledgeMutations.get(projectId) ?? 0) > 0 ||
      (knowledgeMutationEpoch.get(projectId) ?? 0) !== startMutationEpoch
    ) {
      pendingKnowledgeRefresh.add(projectId);
      return true;
    }
    return false;
  };

  const outlineSlice = createAbortableSlice<string, PlanningKnowledgeOutlineSnapshot, number>({
    runtime,
    keyOf: (projectId) => projectId,
    cloneParams: (projectId) => projectId,
    readSource: (projectId) => ({ projectId, scope: "knowledge", resourceId: projectId }),
    beforeFetch: (projectId) => knowledgeMutationEpoch.get(projectId) ?? 0,
    fetch: (projectId, signal) => runtime.transport().listKnowledgeOutline(projectId, signal),
    onData: (projectId, data, startMutationEpoch) => {
      if (hasPendingMutation(projectId, startMutationEpoch)) return false;
      setOutlineStore(reconcile(data, planningRowKey));
      outlineCache.set(projectId, { snapshot: data, updatedAt: Date.now() });
      void runtime.localCache().write(`knowledge-outline:${projectId}`, data);
      return true;
    },
    onClear: () => setOutlineStore(reconcile({ pages: [] }, planningRowKey)),
    onParamsChange: (previous, projectId, controls) => {
      if (previous === projectId) return;
      controls.cancelIfKeyDiffers(projectId);
      controls.setCompleteness("unknown");
      controls.setError(undefined);
      const cached = outlineCache.get(projectId);
      if (cached) {
        setOutlineStore(reconcile(cached.snapshot, planningRowKey));
        controls.setHydrated(true);
      } else {
        setOutlineStore(reconcile({ pages: [] }, planningRowKey));
        controls.setHydrated(false);
        const epoch = runtime.identityEpoch();
        void runtime
          .localCache()
          .read<PlanningKnowledgeOutlineSnapshot>(`knowledge-outline:${projectId}`)
          .then((stored) => {
            if (
              runtime.isDisposed() ||
              epoch !== runtime.identityEpoch() ||
              untrack(runtime.authFailed) ||
              untrack(outlineSlice.activeParams) !== projectId ||
              untrack(outlineSlice.completeness) === "complete"
            ) {
              return;
            }
            if (!stored) return;
            setOutlineStore(reconcile(stored, planningRowKey));
            controls.setHydrated(true);
          });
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
    beforeFetch: (target) => knowledgeMutationEpoch.get(target.projectId) ?? 0,
    fetch: (target, signal) =>
      runtime.transport().getKnowledgePage(target.projectId, target.pageId, signal),
    onData: (target, data, startMutationEpoch) => {
      if (hasPendingMutation(target.projectId, startMutationEpoch)) return false;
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
      controls.setCompleteness("unknown");
      controls.setError(undefined);
      // When only pageId changes within the same project, observeKabiroRead's
      // source scope did not change so we fetch the newly selected page directly.
      if (!controls.observed || !projectChanged) controls.refresh();
    },
  });

  function persistCurrentOutlineSnapshot(projectId: string) {
    if (untrack(outlineSlice.activeParams) !== projectId) return;
    const data = structuredClone(snapshot(outlineStore));
    outlineCache.set(projectId, { snapshot: data, updatedAt: Date.now() });
    void runtime.localCache().write(`knowledge-outline:${projectId}`, data);
  }

  function beginKnowledgeMutation(projectId: string) {
    activeKnowledgeMutations.set(projectId, (activeKnowledgeMutations.get(projectId) ?? 0) + 1);
    knowledgeMutationEpoch.set(projectId, (knowledgeMutationEpoch.get(projectId) ?? 0) + 1);
  }

  function finishKnowledgeMutation(projectId: string) {
    const nextCount = Math.max(0, (activeKnowledgeMutations.get(projectId) ?? 1) - 1);
    if (nextCount === 0) activeKnowledgeMutations.delete(projectId);
    else activeKnowledgeMutations.set(projectId, nextCount);
    knowledgeMutationEpoch.set(projectId, (knowledgeMutationEpoch.get(projectId) ?? 0) + 1);
    if (nextCount === 0 && pendingKnowledgeRefresh.delete(projectId)) {
      if (untrack(outlineSlice.activeParams) === projectId) outlineSlice.refreshIfActive();
      if (untrack(pageSlice.activeParams)?.projectId === projectId) pageSlice.refreshIfActive();
    }
  }

  function preloadKnowledgeOutline(projectId: string) {
    if (!projectId || runtime.isDisposed() || untrack(runtime.authFailed)) return;
    if (preloadOutlineInFlight.has(projectId)) return;
    const cached = outlineCache.get(projectId);
    if (cached && Date.now() - cached.updatedAt < PRELOAD_FRESH_MS) return;
    const epoch = runtime.identityEpoch();
    preloadOutlineInFlight.add(projectId);
    void runtime
      .transport()
      .listKnowledgeOutline(projectId)
      .then((data) => {
        if (
          runtime.isDisposed() ||
          epoch !== runtime.identityEpoch() ||
          untrack(runtime.authFailed)
        )
          return;
        outlineCache.set(projectId, { snapshot: data, updatedAt: Date.now() });
        void runtime.localCache().write(`knowledge-outline:${projectId}`, data);
      })
      .catch(() => {
        // Preloads are speculative and stay silent on failure.
      })
      .finally(() => {
        preloadOutlineInFlight.delete(projectId);
      });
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
    pendingKnowledgeRefresh,
    persistCurrentOutlineSnapshot,
    beginKnowledgeMutation,
    finishKnowledgeMutation,
  };

  return {
    useKnowledgeOutline(
      projectId: Accessor<string | null>,
    ): PlanningQueryResult<PlanningKnowledgePageOutline[] | undefined> {
      return outlineSlice.bind(projectId, () =>
        outlineSlice.hydrated() ? outlineStore.pages : undefined,
      );
    },

    useKnowledgePage(
      params: Accessor<PlanningKnowledgePageQueryParams | null>,
    ): PlanningQueryResult<PlanningKnowledgePage | undefined> {
      return pageSlice.bind(params, () => pageStore.page);
    },

    preloadKnowledgeOutline,
    mutatorDeps,

    refreshIfActive() {
      outlineSlice.refreshIfActive();
      pageSlice.refreshIfActive();
    },

    reset() {
      outlineCache.clear();
      preloadOutlineInFlight.clear();
      activeKnowledgeMutations.clear();
      knowledgeMutationEpoch.clear();
      pendingKnowledgeRefresh.clear();
      pageCache.clear();
      outlineSlice.reset();
      pageSlice.reset();
    },
  };
}

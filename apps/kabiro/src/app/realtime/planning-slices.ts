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
import { observeKabiroRead } from "./reads";

export interface PlanningSliceRuntime {
  readonly transport: () => PlanningTransport;
  readonly localCache: () => PlanningLocalCache;
  readonly isDisposed: () => boolean;
  readonly identityEpoch: () => number;
  readonly authFailed: Accessor<boolean>;
  readonly onUnauthorized: () => void;
}

export function createTicketListSlice<TParams extends { readonly projectId: string }>(options: {
  readonly runtime: PlanningSliceRuntime;
  readonly fetch: (params: TParams, signal: AbortSignal) => Promise<{ tickets: PlanningTicket[] }>;
  readonly paramsChanged: (previous: TParams, next: TParams) => boolean;
}) {
  const { runtime } = options;
  const [store, setStore] = createStore<{ tickets: PlanningTicket[] }>({ tickets: [] });
  const [paramsRef, setParamsRef] = createSignal<
    { readonly read: Accessor<TParams | null> } | undefined
  >(undefined);
  const activeParams = () => (runtime.authFailed() ? null : (paramsRef()?.read() ?? null));
  const [hydrated, setHydrated] = createSignal(false);
  const [completeness, setCompleteness] = createSignal<PlanningQueryCompleteness>("unknown");
  const [error, setError] = createSignal<PlanningQueryError | undefined>(undefined);
  let fetchSeq = 0;
  let abort: AbortController | undefined;
  let abortProjectId: string | undefined;

  async function refresh(signal?: AbortSignal) {
    const target = untrack(activeParams);
    if (!target || runtime.isDisposed() || untrack(runtime.authFailed)) return;
    const epoch = runtime.identityEpoch();
    const seq = ++fetchSeq;

    abort?.abort();
    const controller = new AbortController();
    abort = controller;
    abortProjectId = target.projectId;
    const onExternalAbort = () => controller.abort();
    signal?.addEventListener("abort", onExternalAbort, { once: true });

    try {
      const data = await options.fetch(target, controller.signal);
      if (
        runtime.isDisposed() ||
        epoch !== runtime.identityEpoch() ||
        seq !== fetchSeq ||
        untrack(runtime.authFailed) ||
        untrack(activeParams)?.projectId !== target.projectId
      ) {
        return;
      }
      setStore(reconcile(data, planningRowKey));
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
        retry: () => void refresh(),
      });
      throw cause;
    } finally {
      signal?.removeEventListener("abort", onExternalAbort);
      if (abort === controller) {
        abort = undefined;
        abortProjectId = undefined;
      }
    }
  }

  let observed = false;
  let prevParams: TParams | null = null;
  createEffect(activeParams, (target) => {
    const previous = prevParams;
    prevParams = target ? { ...target } : null;
    if (!target) {
      abort?.abort();
      abort = undefined;
      abortProjectId = undefined;
      setStore(reconcile({ tickets: [] }, planningRowKey));
      setHydrated(false);
      setCompleteness("unknown");
      setError(undefined);
      return;
    }
    if (previous?.projectId !== target.projectId) {
      if (abortProjectId !== target.projectId) {
        abort?.abort();
        abort = undefined;
        abortProjectId = undefined;
      }
      setStore(reconcile({ tickets: [] }, planningRowKey));
      setHydrated(false);
      setCompleteness("unknown");
      setError(undefined);
      if (!observed) void refresh().catch(() => {});
      return;
    }
    if (previous && options.paramsChanged(previous, target)) {
      setCompleteness("unknown");
      setError(undefined);
      void refresh().catch(() => {});
    }
  });

  observed = observeKabiroRead(
    () => {
      const target = activeParams();
      return target
        ? { projectId: target.projectId, scope: "planning", resourceId: target.projectId }
        : null;
    },
    (signal) => refresh(signal),
  );

  const retry = () => void refresh().catch(() => {});

  return {
    useSlice(params: Accessor<TParams | null>): PlanningQueryResult<PlanningTicket[] | undefined> {
      const ref = { read: params };
      setParamsRef(ref);
      onCleanup(() => {
        if (untrack(paramsRef) === ref) setParamsRef(undefined);
      });
      const isActive = () => Boolean(activeParams());
      return {
        data: () => (isActive() && hydrated() ? store.tickets : undefined),
        completeness: () => (isActive() ? completeness() : "unknown"),
        error: () => (isActive() ? error() : undefined),
        retry,
      };
    },
    refreshIfActive() {
      if (untrack(activeParams)) void refresh().catch(() => {});
    },
    reset() {
      abort?.abort();
      abort = undefined;
      setStore(reconcile({ tickets: [] }, planningRowKey));
      setHydrated(false);
      setCompleteness("unknown");
      setError(undefined);
    },
  };
}

export function createKnowledgeSlices(runtime: PlanningSliceRuntime) {
  const [outlineStore, setOutlineStore] = createStore<PlanningKnowledgeOutlineSnapshot>({
    pages: [],
  });
  const [outlineProjectRef, setOutlineProjectRef] = createSignal<
    { readonly read: Accessor<string | null> } | undefined
  >(undefined);
  const activeOutlineProjectId = () =>
    runtime.authFailed() ? null : (outlineProjectRef()?.read() ?? null);
  const [outlineHydrated, setOutlineHydrated] = createSignal(false);
  const [outlineCompleteness, setOutlineCompleteness] =
    createSignal<PlanningQueryCompleteness>("unknown");
  const [outlineError, setOutlineError] = createSignal<PlanningQueryError | undefined>(undefined);
  let outlineFetchSeq = 0;
  let outlineAbort: AbortController | undefined;

  const outlineCache = new Map<
    string,
    { snapshot: PlanningKnowledgeOutlineSnapshot; updatedAt: number }
  >();
  const preloadOutlineInFlight = new Set<string>();
  const activeKnowledgeMutations = new Map<string, number>();
  const knowledgeMutationEpoch = new Map<string, number>();
  const pendingKnowledgeRefresh = new Set<string>();

  const [pageStore, setPageStore] = createStore<{ page: PlanningKnowledgePage | undefined }>({
    page: undefined,
  });
  const [pageParamsRef, setPageParamsRef] = createSignal<
    { readonly read: Accessor<PlanningKnowledgePageQueryParams | null> } | undefined
  >(undefined);
  const activePageParams = () => (runtime.authFailed() ? null : (pageParamsRef()?.read() ?? null));
  const [pageCompleteness, setPageCompleteness] =
    createSignal<PlanningQueryCompleteness>("unknown");
  const [pageError, setPageError] = createSignal<PlanningQueryError | undefined>(undefined);
  const pageCache = new Map<string, PlanningKnowledgePage>();
  let pageFetchSeq = 0;
  let outlineAbortProjectId: string | undefined;
  let pageAbort: AbortController | undefined;
  let pageAbortKey: string | undefined;

  function persistCurrentOutlineSnapshot(projectId: string) {
    if (untrack(activeOutlineProjectId) !== projectId) return;
    const data = structuredClone(snapshot(outlineStore));
    outlineCache.set(projectId, { snapshot: data, updatedAt: Date.now() });
    void runtime.localCache().write(`knowledge-outline:${projectId}`, data);
  }

  async function refreshKnowledgeOutline(signal?: AbortSignal) {
    const projectId = untrack(activeOutlineProjectId);
    if (!projectId || runtime.isDisposed() || untrack(runtime.authFailed)) return;
    const epoch = runtime.identityEpoch();
    const seq = ++outlineFetchSeq;
    const startMutationEpoch = knowledgeMutationEpoch.get(projectId) ?? 0;

    outlineAbort?.abort();
    const controller = new AbortController();
    outlineAbort = controller;
    outlineAbortProjectId = projectId;
    const onExternalAbort = () => controller.abort();
    signal?.addEventListener("abort", onExternalAbort, { once: true });

    try {
      const data = await runtime.transport().listKnowledgeOutline(projectId, controller.signal);
      if (
        runtime.isDisposed() ||
        epoch !== runtime.identityEpoch() ||
        seq !== outlineFetchSeq ||
        untrack(runtime.authFailed) ||
        untrack(activeOutlineProjectId) !== projectId
      ) {
        return;
      }
      if (
        (activeKnowledgeMutations.get(projectId) ?? 0) > 0 ||
        (knowledgeMutationEpoch.get(projectId) ?? 0) !== startMutationEpoch
      ) {
        pendingKnowledgeRefresh.add(projectId);
        return;
      }
      setOutlineStore(reconcile(data, planningRowKey));
      setOutlineHydrated(true);
      setOutlineCompleteness("complete");
      setOutlineError(undefined);
      outlineCache.set(projectId, { snapshot: data, updatedAt: Date.now() });
      void runtime.localCache().write(`knowledge-outline:${projectId}`, data);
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
      setOutlineError({
        message: plainErrorFor(cause),
        retry: () => void refreshKnowledgeOutline(),
      });
      throw cause;
    } finally {
      signal?.removeEventListener("abort", onExternalAbort);
      if (outlineAbort === controller) {
        outlineAbort = undefined;
        outlineAbortProjectId = undefined;
      }
    }
  }

  async function refreshKnowledgePage(signal?: AbortSignal) {
    const target = untrack(activePageParams);
    if (!target || runtime.isDisposed() || untrack(runtime.authFailed)) return;
    const epoch = runtime.identityEpoch();
    const seq = ++pageFetchSeq;
    const startMutationEpoch = knowledgeMutationEpoch.get(target.projectId) ?? 0;

    pageAbort?.abort();
    const controller = new AbortController();
    pageAbort = controller;
    pageAbortKey = `${target.projectId}:${target.pageId}`;
    const onExternalAbort = () => controller.abort();
    signal?.addEventListener("abort", onExternalAbort, { once: true });

    try {
      const data = await runtime
        .transport()
        .getKnowledgePage(target.projectId, target.pageId, controller.signal);
      const current = untrack(activePageParams);
      if (
        runtime.isDisposed() ||
        epoch !== runtime.identityEpoch() ||
        seq !== pageFetchSeq ||
        untrack(runtime.authFailed) ||
        current?.projectId !== target.projectId ||
        current?.pageId !== target.pageId
      ) {
        return;
      }
      if (
        (activeKnowledgeMutations.get(target.projectId) ?? 0) > 0 ||
        (knowledgeMutationEpoch.get(target.projectId) ?? 0) !== startMutationEpoch
      ) {
        pendingKnowledgeRefresh.add(target.projectId);
        return;
      }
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
      setPageCompleteness("complete");
      setPageError(undefined);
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
      setPageError({
        message: plainErrorFor(cause),
        retry: () => void refreshKnowledgePage(),
      });
      throw cause;
    } finally {
      signal?.removeEventListener("abort", onExternalAbort);
      if (pageAbort === controller) {
        pageAbort = undefined;
        pageAbortKey = undefined;
      }
    }
  }

  let outlineObserved = false;
  let pageObserved = false;

  let prevOutlineProjectId: string | null = null;
  createEffect(activeOutlineProjectId, (projectId) => {
    const previous = prevOutlineProjectId;
    prevOutlineProjectId = projectId;
    if (!projectId) {
      outlineAbort?.abort();
      outlineAbort = undefined;
      outlineAbortProjectId = undefined;
      setOutlineStore(reconcile({ pages: [] }, planningRowKey));
      setOutlineHydrated(false);
      setOutlineCompleteness("unknown");
      setOutlineError(undefined);
      return;
    }
    if (previous !== projectId) {
      if (outlineAbortProjectId !== projectId) {
        outlineAbort?.abort();
        outlineAbort = undefined;
        outlineAbortProjectId = undefined;
      }
      setOutlineCompleteness("unknown");
      setOutlineError(undefined);
      const cached = outlineCache.get(projectId);
      if (cached) {
        setOutlineStore(reconcile(cached.snapshot, planningRowKey));
        setOutlineHydrated(true);
      } else {
        setOutlineStore(reconcile({ pages: [] }, planningRowKey));
        setOutlineHydrated(false);
        const epoch = runtime.identityEpoch();
        void runtime
          .localCache()
          .read<PlanningKnowledgeOutlineSnapshot>(`knowledge-outline:${projectId}`)
          .then((stored) => {
            if (
              runtime.isDisposed() ||
              epoch !== runtime.identityEpoch() ||
              untrack(runtime.authFailed) ||
              untrack(activeOutlineProjectId) !== projectId ||
              untrack(outlineCompleteness) === "complete"
            ) {
              return;
            }
            if (!stored) return;
            setOutlineStore(reconcile(stored, planningRowKey));
            setOutlineHydrated(true);
          });
      }
      if (!outlineObserved) void refreshKnowledgeOutline().catch(() => {});
    }
  });

  let prevPageParams: PlanningKnowledgePageQueryParams | null = null;
  createEffect(activePageParams, (target) => {
    const previous = prevPageParams;
    prevPageParams = target ? { ...target } : null;
    if (!target) {
      pageAbort?.abort();
      pageAbort = undefined;
      pageAbortKey = undefined;
      setPageStore((draft) => {
        draft.page = undefined;
      });
      setPageCompleteness("unknown");
      setPageError(undefined);
      return;
    }
    const projectChanged = previous?.projectId !== target.projectId;
    const pageChanged = previous?.pageId !== target.pageId;
    if (projectChanged || pageChanged) {
      const nextKey = `${target.projectId}:${target.pageId}`;
      if (pageAbortKey !== nextKey) {
        pageAbort?.abort();
        pageAbort = undefined;
        pageAbortKey = undefined;
      }
      const cached = pageCache.get(nextKey);
      setPageStore((draft) => {
        draft.page = cached;
      });
      setPageCompleteness("unknown");
      setPageError(undefined);
      // When only pageId changes within the same project, observeKabiroRead's
      // source scope did not change so we fetch the newly selected page directly.
      if (!pageObserved || !projectChanged) {
        void refreshKnowledgePage().catch(() => {});
      }
    }
  });

  outlineObserved = observeKabiroRead(
    () => {
      const projectId = activeOutlineProjectId();
      return projectId ? { projectId, scope: "knowledge", resourceId: projectId } : null;
    },
    (signal) => refreshKnowledgeOutline(signal),
  );

  pageObserved = observeKabiroRead(
    () => {
      const target = activePageParams();
      return target
        ? { projectId: target.projectId, scope: "knowledge", resourceId: target.projectId }
        : null;
    },
    (signal) => refreshKnowledgePage(signal),
  );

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
      if (untrack(activeOutlineProjectId) === projectId) {
        void refreshKnowledgeOutline().catch(() => {});
      }
      if (untrack(activePageParams)?.projectId === projectId) {
        void refreshKnowledgePage().catch(() => {});
      }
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

  const retryOutline = () => void refreshKnowledgeOutline().catch(() => {});
  const retryPage = () => void refreshKnowledgePage().catch(() => {});

  const mutatorDeps: PlanningKnowledgeMutatorDeps = {
    transport: runtime.transport,
    onUnauthorized: runtime.onUnauthorized,
    outlineStore,
    setOutlineStore,
    pageStore,
    setPageStore,
    activeOutlineProjectId,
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
      const ref = { read: projectId };
      setOutlineProjectRef(ref);
      onCleanup(() => {
        if (untrack(outlineProjectRef) === ref) setOutlineProjectRef(undefined);
      });
      const isActive = () => Boolean(activeOutlineProjectId());
      return {
        data: () => (isActive() && outlineHydrated() ? outlineStore.pages : undefined),
        completeness: () => (isActive() ? outlineCompleteness() : "unknown"),
        error: () => (isActive() ? outlineError() : undefined),
        retry: retryOutline,
      };
    },

    useKnowledgePage(
      params: Accessor<PlanningKnowledgePageQueryParams | null>,
    ): PlanningQueryResult<PlanningKnowledgePage | undefined> {
      const ref = { read: params };
      setPageParamsRef(ref);
      onCleanup(() => {
        if (untrack(pageParamsRef) === ref) setPageParamsRef(undefined);
      });
      const isActive = () => Boolean(activePageParams());
      return {
        data: () => (isActive() ? pageStore.page : undefined),
        completeness: () => (isActive() ? pageCompleteness() : "unknown"),
        error: () => (isActive() ? pageError() : undefined),
        retry: retryPage,
      };
    },

    preloadKnowledgeOutline,
    mutatorDeps,

    refreshIfActive() {
      if (untrack(activeOutlineProjectId)) void refreshKnowledgeOutline().catch(() => {});
      if (untrack(activePageParams)) void refreshKnowledgePage().catch(() => {});
    },

    reset() {
      outlineAbort?.abort();
      outlineAbort = undefined;
      pageAbort?.abort();
      pageAbort = undefined;
      outlineCache.clear();
      preloadOutlineInFlight.clear();
      activeKnowledgeMutations.clear();
      knowledgeMutationEpoch.clear();
      pendingKnowledgeRefresh.clear();
      pageCache.clear();

      setOutlineStore(reconcile({ pages: [] }, planningRowKey));
      setOutlineHydrated(false);
      setOutlineCompleteness("unknown");
      setOutlineError(undefined);

      setPageStore((draft) => {
        draft.page = undefined;
      });
      setPageCompleteness("unknown");
      setPageError(undefined);
    },
  };
}

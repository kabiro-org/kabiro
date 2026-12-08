import {
  type Accessor,
  createContext,
  createEffect,
  createSignal,
  createStore,
  onCleanup,
  type ParentProps,
  reconcile,
  snapshot,
  untrack,
  useContext,
} from "solid-js";
import type {
  PlanningDependency,
  PlanningEpic,
  PlanningKnowledgePage,
  PlanningKnowledgePageOutline,
  PlanningMembership,
  PlanningProject,
  PlanningProjectBoardSnapshot,
  PlanningProjectsSnapshot,
  PlanningTicket,
} from "../../planning/board/contracts";
import { plainErrorFor } from "../../shared/command-error";
import { createPlanningLocalCache, type PlanningLocalCache } from "./planning-cache-idb";
import { createPlanningMutators } from "./planning-mutators";
import {
  createKnowledgeSlices,
  createTicketListSlice,
  type PlanningSliceRuntime,
} from "./planning-slices";
import {
  defaultPlanningTransport,
  EMPTY_BOARD,
  EMPTY_PROJECTS,
  isAbortError,
  isUnauthenticated,
  PLANNING_CACHE_SCHEMA_VERSION,
  PRELOAD_FRESH_MS,
  type PendingBackgroundEntry,
  type PlanningBoardQueryParams,
  type PlanningFindTicketsQueryParams,
  type PlanningKnowledgePageQueryParams,
  type PlanningMutators,
  type PlanningQueryResult,
  type PlanningTransport,
  type PlanningTrashQueryParams,
  planningRowKey,
} from "./planning-types";
import { observeKabiroRead, SYSTEM_SCOPE_PROJECT_ID, useKabiroReadConnection } from "./reads";

export type PlanningQueryCompleteness = "complete" | "unknown";

export type PlanningQueryError = {
  readonly message: string;
  readonly retry?: () => void;
};

export interface PlanningMutationHandle<T = unknown> {
  readonly client: Promise<void>;
  readonly server: Promise<T>;
}

export interface PlanningClient {
  useProjects(): {
    readonly projects: PlanningQueryResult<PlanningProject[] | undefined>;
    readonly memberships: PlanningQueryResult<PlanningMembership[] | undefined>;
  };
  useBoard(params: Accessor<PlanningBoardQueryParams | null>): {
    readonly tickets: PlanningQueryResult<PlanningTicket[] | undefined>;
    readonly history: PlanningQueryResult<PlanningTicket[] | undefined>;
    readonly prerequisiteTickets: PlanningQueryResult<PlanningTicket[] | undefined>;
    readonly epics: PlanningQueryResult<PlanningEpic[] | undefined>;
    readonly dependencies: PlanningQueryResult<PlanningDependency[] | undefined>;
  };
  useTrash(
    params: Accessor<PlanningTrashQueryParams | null>,
  ): PlanningQueryResult<PlanningTicket[] | undefined>;
  useFindTickets(
    params: Accessor<PlanningFindTicketsQueryParams | null>,
  ): PlanningQueryResult<PlanningTicket[] | undefined>;
  useKnowledgeOutline(
    projectId: Accessor<string | null>,
  ): PlanningQueryResult<PlanningKnowledgePageOutline[] | undefined>;
  useKnowledgePage(
    params: Accessor<PlanningKnowledgePageQueryParams | null>,
  ): PlanningQueryResult<PlanningKnowledgePage | undefined>;
  preloadProject(projectId: string): void;
  preloadKnowledgeOutline(projectId: string): void;
  readonly mutate: PlanningMutators;
}

interface PlanningProviderProps extends ParentProps {
  readonly userId: string;
  readonly cacheScope: string;
  readonly systemManager: boolean;
  readonly transport?: PlanningTransport;
  readonly cache?: PlanningLocalCache;
}

const PlanningContext = createContext<PlanningClient | null>(null);

export function PlanningProvider(props: PlanningProviderProps) {
  const readConnection = useKabiroReadConnection();
  const transport = () => props.transport ?? defaultPlanningTransport;
  let localCache: PlanningLocalCache =
    props.cache ??
    createPlanningLocalCache({
      userId: props.userId,
      cacheScope: props.cacheScope,
      schemaVersion: PLANNING_CACHE_SCHEMA_VERSION,
    });

  let disposed = false;
  let identityEpoch = 0;
  onCleanup(() => {
    disposed = true;
  });

  const [authFailed, setAuthFailed] = createSignal(false);

  // ---------------------------------------------------------------------------
  // Projects & Memberships Slice
  // ---------------------------------------------------------------------------
  const [projectsStore, setProjectsStore] = createStore<PlanningProjectsSnapshot>({
    projects: [],
    memberships: [],
  });
  const [projectsHydrated, setProjectsHydrated] = createSignal(false);
  const [projectsCompleteness, setProjectsCompleteness] =
    createSignal<PlanningQueryCompleteness>("unknown");
  const [projectsError, setProjectsError] = createSignal<PlanningQueryError | undefined>(undefined);
  let projectsFetchSeq = 0;

  // Per-project in-flight optimistic background mutation tracking so switching
  // projects or receiving concurrent SSE refreshes never clobbers an active save.
  let backgroundSeq = 0;
  const pendingBackgrounds = new Map<string, PendingBackgroundEntry>();

  // ---------------------------------------------------------------------------
  // Active Board Slice + Per-Project Memory Cache
  // ---------------------------------------------------------------------------
  const [boardStore, setBoardStore] = createStore<PlanningProjectBoardSnapshot>({
    activeTickets: [],
    historyTickets: [],
    prerequisiteTickets: [],
    epics: [],
    dependencies: [],
  });
  const [boardParamsRef, setBoardParamsRef] = createSignal<
    { readonly read: Accessor<PlanningBoardQueryParams | null> } | undefined
  >(undefined);
  const activeBoardParams = () => (authFailed() ? null : (boardParamsRef()?.read() ?? null));
  const [boardHydrated, setBoardHydrated] = createSignal(false);
  const [boardCompleteness, setBoardCompleteness] =
    createSignal<PlanningQueryCompleteness>("unknown");
  const [boardError, setBoardError] = createSignal<PlanningQueryError | undefined>(undefined);
  let boardFetchSeq = 0;
  let boardAbort: AbortController | undefined;
  let boardAbortProjectId: string | undefined;
  let activeBoardProjectId: string | undefined;

  const boardCache = new Map<
    string,
    { snapshot: PlanningProjectBoardSnapshot; updatedAt: number }
  >();
  const preloadBoardInFlight = new Set<string>();
  const activeBoardMutations = new Map<string, number>();
  const boardMutationEpoch = new Map<string, number>();
  const pendingBoardRefresh = new Set<string>();

  // ---------------------------------------------------------------------------
  // Trash, Find Tickets, and Knowledge Slices
  // ---------------------------------------------------------------------------
  const runtime: PlanningSliceRuntime = {
    transport,
    localCache: () => localCache,
    isDisposed: () => disposed,
    identityEpoch: () => identityEpoch,
    authFailed,
    onUnauthorized: handleUnauthorized,
  };

  const trashSlice = createTicketListSlice<PlanningTrashQueryParams>({
    runtime,
    fetch: (params, signal) => transport().listTrashTickets(params, signal),
    paramsChanged: (previous, next) => previous.limit !== next.limit,
  });

  const findSlice = createTicketListSlice<PlanningFindTicketsQueryParams>({
    runtime,
    fetch: (params, signal) => transport().findTickets(params, signal),
    paramsChanged: (previous, next) => previous.text !== next.text,
  });

  const knowledgeSlices = createKnowledgeSlices(runtime);

  // ---------------------------------------------------------------------------
  // Auth / Identity Reset Helpers
  // ---------------------------------------------------------------------------
  function clearAllState() {
    identityEpoch += 1;
    boardAbort?.abort();
    boardAbort = undefined;
    activeBoardProjectId = undefined;

    pendingBackgrounds.clear();
    boardCache.clear();
    preloadBoardInFlight.clear();
    activeBoardMutations.clear();
    boardMutationEpoch.clear();
    pendingBoardRefresh.clear();

    setProjectsStore(reconcile(EMPTY_PROJECTS, planningRowKey));
    setProjectsHydrated(false);
    setProjectsCompleteness("unknown");
    setProjectsError(undefined);

    setBoardStore(reconcile(EMPTY_BOARD, planningRowKey));
    setBoardHydrated(false);
    setBoardCompleteness("unknown");
    setBoardError(undefined);

    trashSlice.reset();
    findSlice.reset();
    knowledgeSlices.reset();
  }

  function handleUnauthorized() {
    setAuthFailed(true);
    clearAllState();
    readConnection.markNeedsAuth();
  }

  function applyPendingBackgrounds(projects: PlanningProject[]): PlanningProject[] {
    if (pendingBackgrounds.size === 0) return projects;
    return projects.map((project) => {
      const pending = pendingBackgrounds.get(project.id);
      return pending ? { ...project, desktopBackgroundKey: pending.key } : project;
    });
  }

  function persistCurrentProjectsSnapshot() {
    const data = structuredClone(snapshot(projectsStore));
    void localCache.write("projects", data);
  }

  function persistCurrentBoardSnapshot(projectId: string) {
    if (activeBoardProjectId !== projectId) return;
    const data = structuredClone(snapshot(boardStore));
    boardCache.set(projectId, { snapshot: data, updatedAt: Date.now() });
    void localCache.write(`board:${projectId}`, data);
  }

  // ---------------------------------------------------------------------------
  // Server Fetchers
  // ---------------------------------------------------------------------------
  async function refreshProjects(signal?: AbortSignal) {
    if (disposed || untrack(authFailed)) return;
    const epoch = identityEpoch;
    const seq = ++projectsFetchSeq;
    try {
      const data = await transport().listProjects(signal);
      if (disposed || epoch !== identityEpoch || seq !== projectsFetchSeq || untrack(authFailed)) {
        return;
      }
      const next: PlanningProjectsSnapshot = {
        projects: applyPendingBackgrounds(data.projects),
        memberships: data.memberships,
      };
      setProjectsStore(reconcile(next, planningRowKey));
      setProjectsHydrated(true);
      setProjectsCompleteness("complete");
      setProjectsError(undefined);
      void localCache.write("projects", pendingBackgrounds.size === 0 ? data : next);
    } catch (cause) {
      if (isAbortError(cause, signal) || disposed || epoch !== identityEpoch) return;
      if (isUnauthenticated(cause)) {
        handleUnauthorized();
        return;
      }
      setProjectsError({
        message: plainErrorFor(cause),
        retry: () => void refreshProjects(),
      });
      throw cause;
    }
  }

  async function refreshBoard(signal?: AbortSignal) {
    const target = untrack(activeBoardParams);
    if (!target || disposed || untrack(authFailed)) return;
    const epoch = identityEpoch;
    const seq = ++boardFetchSeq;
    const startMutationEpoch = boardMutationEpoch.get(target.projectId) ?? 0;

    boardAbort?.abort();
    const controller = new AbortController();
    boardAbort = controller;
    boardAbortProjectId = target.projectId;
    const onExternalAbort = () => controller.abort();
    signal?.addEventListener("abort", onExternalAbort, { once: true });

    try {
      const data = await transport().getProjectBoard(target, controller.signal);
      if (
        disposed ||
        epoch !== identityEpoch ||
        seq !== boardFetchSeq ||
        untrack(authFailed) ||
        untrack(activeBoardParams)?.projectId !== target.projectId
      ) {
        return;
      }
      if (
        (activeBoardMutations.get(target.projectId) ?? 0) > 0 ||
        (boardMutationEpoch.get(target.projectId) ?? 0) !== startMutationEpoch
      ) {
        // A local optimistic mutation ran while this read was in flight; defer overwrite.
        pendingBoardRefresh.add(target.projectId);
        return;
      }
      setBoardStore(reconcile(data, planningRowKey));
      setBoardHydrated(true);
      setBoardCompleteness("complete");
      setBoardError(undefined);
      boardCache.set(target.projectId, { snapshot: data, updatedAt: Date.now() });
      void localCache.write(`board:${target.projectId}`, data);
    } catch (cause) {
      if (isAbortError(cause, controller.signal) || disposed || epoch !== identityEpoch) return;
      if (isUnauthenticated(cause)) {
        handleUnauthorized();
        return;
      }
      setBoardError({
        message: plainErrorFor(cause),
        retry: () => void refreshBoard(),
      });
      throw cause;
    } finally {
      signal?.removeEventListener("abort", onExternalAbort);
      if (boardAbort === controller) {
        boardAbort = undefined;
        boardAbortProjectId = undefined;
      }
    }
  }

  // ---------------------------------------------------------------------------
  // Scoped IDB Hydration + Identity Reset Effect
  // ---------------------------------------------------------------------------
  function hydrateProjectsFromCache(epoch: number) {
    void localCache.read<PlanningProjectsSnapshot>("projects").then((cached) => {
      if (
        disposed ||
        epoch !== identityEpoch ||
        untrack(authFailed) ||
        untrack(projectsCompleteness) === "complete"
      ) {
        return;
      }
      if (!cached) return;
      setProjectsStore(
        reconcile(
          {
            projects: applyPendingBackgrounds(cached.projects),
            memberships: cached.memberships,
          },
          planningRowKey,
        ),
      );
      setProjectsHydrated(true);
    });
  }

  let lastIdentityKey = `${props.userId}\0${props.cacheScope}`;
  hydrateProjectsFromCache(identityEpoch);

  createEffect(
    () => `${props.userId}\0${props.cacheScope}`,
    (nextKey) => {
      if (nextKey === lastIdentityKey) return;
      lastIdentityKey = nextKey;
      setAuthFailed(false);
      clearAllState();
      localCache =
        props.cache ??
        createPlanningLocalCache({
          userId: props.userId,
          cacheScope: props.cacheScope,
          schemaVersion: PLANNING_CACHE_SCHEMA_VERSION,
        });
      hydrateProjectsFromCache(identityEpoch);
      void refreshProjects().catch(() => {});
      if (untrack(activeBoardParams)) void refreshBoard().catch(() => {});
      trashSlice.refreshIfActive();
      findSlice.refreshIfActive();
      knowledgeSlices.refreshIfActive();
    },
  );

  // ---------------------------------------------------------------------------
  // Board Parameter Change & Local Cache Hydration Effect
  // Registered BEFORE observeKabiroRead so project resets/IDB hydration never
  // abort a fresh fetch just started by observeKabiroRead for the same project.
  // ---------------------------------------------------------------------------
  let boardObserved = false;
  let prevBoardParams: PlanningBoardQueryParams | null = null;
  createEffect(activeBoardParams, (target) => {
    const previous = prevBoardParams;
    prevBoardParams = target ? { ...target } : null;
    if (!target) {
      boardAbort?.abort();
      boardAbort = undefined;
      boardAbortProjectId = undefined;
      activeBoardProjectId = undefined;
      setBoardStore(reconcile(EMPTY_BOARD, planningRowKey));
      setBoardHydrated(false);
      setBoardCompleteness("unknown");
      setBoardError(undefined);
      return;
    }

    const projectChanged = previous?.projectId !== target.projectId;
    if (projectChanged) {
      if (boardAbortProjectId !== target.projectId) {
        boardAbort?.abort();
        boardAbort = undefined;
        boardAbortProjectId = undefined;
      }
      activeBoardProjectId = target.projectId;
      setBoardCompleteness("unknown");
      setBoardError(undefined);

      const cached = boardCache.get(target.projectId);
      if (cached) {
        setBoardStore(reconcile(cached.snapshot, planningRowKey));
        setBoardHydrated(true);
      } else {
        setBoardStore(reconcile(EMPTY_BOARD, planningRowKey));
        setBoardHydrated(false);
        const epoch = identityEpoch;
        const requestedProjectId = target.projectId;
        void localCache
          .read<PlanningProjectBoardSnapshot>(`board:${requestedProjectId}`)
          .then((stored) => {
            if (
              disposed ||
              epoch !== identityEpoch ||
              untrack(authFailed) ||
              activeBoardProjectId !== requestedProjectId ||
              untrack(boardCompleteness) === "complete"
            ) {
              return;
            }
            if (!stored) return;
            setBoardStore(reconcile(stored, planningRowKey));
            setBoardHydrated(true);
          });
      }
      if (!boardObserved) void refreshBoard().catch(() => {});
      return;
    }

    // Same project, expanded limits -> retain current rows and fetch updated window.
    if (
      previous &&
      (previous.activeLimit !== target.activeLimit || previous.historyLimit !== target.historyLimit)
    ) {
      setBoardCompleteness("unknown");
      setBoardError(undefined);
      void refreshBoard().catch(() => {});
    }
  });

  // ---------------------------------------------------------------------------
  // Live SSE Subscriptions via KabiroReadProvider
  // ---------------------------------------------------------------------------
  const projectsObserved = observeKabiroRead(
    () =>
      authFailed()
        ? null
        : {
            projectId: SYSTEM_SCOPE_PROJECT_ID,
            scope: "projects",
            resourceId: SYSTEM_SCOPE_PROJECT_ID,
          },
    (signal) => refreshProjects(signal),
  );
  if (!projectsObserved) {
    void refreshProjects().catch(() => {});
  }

  boardObserved = observeKabiroRead(
    () => {
      const target = activeBoardParams();
      return target
        ? { projectId: target.projectId, scope: "planning", resourceId: target.projectId }
        : null;
    },
    (signal) => refreshBoard(signal),
  );

  // ---------------------------------------------------------------------------
  // Board In-Flight Mutation Tracking + Optimistic Mutators
  // ---------------------------------------------------------------------------
  function beginBoardMutation(projectId: string) {
    activeBoardMutations.set(projectId, (activeBoardMutations.get(projectId) ?? 0) + 1);
    boardMutationEpoch.set(projectId, (boardMutationEpoch.get(projectId) ?? 0) + 1);
  }

  function finishBoardMutation(projectId: string) {
    const nextCount = Math.max(0, (activeBoardMutations.get(projectId) ?? 1) - 1);
    if (nextCount === 0) activeBoardMutations.delete(projectId);
    else activeBoardMutations.set(projectId, nextCount);
    boardMutationEpoch.set(projectId, (boardMutationEpoch.get(projectId) ?? 0) + 1);
    if (nextCount === 0 && pendingBoardRefresh.delete(projectId)) {
      if (activeBoardProjectId === projectId) void refreshBoard().catch(() => {});
    }
  }

  const mutate = createPlanningMutators({
    userId: () => props.userId,
    transport,
    onUnauthorized: handleUnauthorized,
    projects: {
      store: projectsStore,
      setStore: setProjectsStore,
      pendingBackgrounds,
      nextBackgroundSeq: () => ++backgroundSeq,
      persistSnapshot: persistCurrentProjectsSnapshot,
    },
    board: {
      store: boardStore,
      setStore: setBoardStore,
      activeProjectId: () => activeBoardProjectId,
      beginMutation: beginBoardMutation,
      finishMutation: finishBoardMutation,
      persistSnapshot: persistCurrentBoardSnapshot,
    },
    knowledge: knowledgeSlices.mutatorDeps,
  });

  // ---------------------------------------------------------------------------
  // Preload Helpers
  // ---------------------------------------------------------------------------
  function preloadProject(projectId: string) {
    if (!projectId || disposed || untrack(authFailed)) return;
    if (preloadBoardInFlight.has(projectId)) return;
    const cached = boardCache.get(projectId);
    if (cached && Date.now() - cached.updatedAt < PRELOAD_FRESH_MS) return;
    const epoch = identityEpoch;
    preloadBoardInFlight.add(projectId);
    void transport()
      .getProjectBoard({ projectId, activeLimit: 201, historyLimit: 51 })
      .then((data) => {
        if (disposed || epoch !== identityEpoch || untrack(authFailed)) return;
        boardCache.set(projectId, { snapshot: data, updatedAt: Date.now() });
        void localCache.write(`board:${projectId}`, data);
      })
      .catch(() => {
        // Preloads are speculative and stay silent on failure.
      })
      .finally(() => {
        preloadBoardInFlight.delete(projectId);
      });
  }

  // ---------------------------------------------------------------------------
  // Client Surface
  // ---------------------------------------------------------------------------
  const retryProjects = () => void refreshProjects().catch(() => {});
  const retryBoard = () => void refreshBoard().catch(() => {});

  const client: PlanningClient = {
    useProjects() {
      return {
        projects: {
          data: () => (projectsHydrated() ? projectsStore.projects : undefined),
          completeness: projectsCompleteness,
          error: projectsError,
          retry: retryProjects,
        },
        memberships: {
          data: () => (projectsHydrated() ? projectsStore.memberships : undefined),
          completeness: projectsCompleteness,
          error: projectsError,
          retry: retryProjects,
        },
      };
    },

    useBoard(params) {
      const ref = { read: params };
      setBoardParamsRef(ref);
      onCleanup(() => {
        if (untrack(boardParamsRef) === ref) setBoardParamsRef(undefined);
      });
      const isBoardActive = () => Boolean(activeBoardParams());
      const makeBoardSlice = <T,>(read: () => T[]): PlanningQueryResult<T[] | undefined> => ({
        data: () => (isBoardActive() && boardHydrated() ? read() : undefined),
        completeness: () => (isBoardActive() ? boardCompleteness() : "unknown"),
        error: () => (isBoardActive() ? boardError() : undefined),
        retry: retryBoard,
      });
      return {
        tickets: makeBoardSlice(() => boardStore.activeTickets),
        history: makeBoardSlice(() => boardStore.historyTickets),
        prerequisiteTickets: makeBoardSlice(() => boardStore.prerequisiteTickets),
        epics: makeBoardSlice(() => boardStore.epics),
        dependencies: makeBoardSlice(() => boardStore.dependencies),
      };
    },

    useTrash: trashSlice.useSlice,
    useFindTickets: findSlice.useSlice,
    useKnowledgeOutline: knowledgeSlices.useKnowledgeOutline,
    useKnowledgePage: knowledgeSlices.useKnowledgePage,

    preloadProject,
    preloadKnowledgeOutline: knowledgeSlices.preloadKnowledgeOutline,
    mutate,
  };

  return PlanningContext({
    value: client,
    get children() {
      return props.children;
    },
  });
}

export function usePlanning(): PlanningClient {
  const client = useContext(PlanningContext);
  if (!client) throw new Error("usePlanning must be called inside PlanningProvider");
  return client;
}

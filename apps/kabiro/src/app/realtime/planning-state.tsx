import {
  type Accessor,
  createContext,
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
import { createPlanningMutators } from "./planning-mutators";
import {
  createAbortableSlice,
  createKnowledgeSlices,
  createMutationGate,
  createSpeculativePreload,
  createTicketListSlice,
  type PlanningSliceRuntime,
} from "./planning-slices";
import {
  defaultPlanningTransport,
  EMPTY_BOARD,
  EMPTY_PROJECTS,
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
import { createChangeEffect, SYSTEM_SCOPE_PROJECT_ID, useKabiroReadConnection } from "./reads";

export type PlanningQueryError = {
  readonly message: string;
  readonly retry?: () => void;
};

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
  readonly transport?: PlanningTransport;
}

const PlanningContext = createContext<PlanningClient | null>(null);

export function PlanningProvider(props: PlanningProviderProps) {
  const readConnection = useKabiroReadConnection();
  const transport = () => props.transport ?? defaultPlanningTransport;

  let disposed = false;
  let identityEpoch = 0;
  onCleanup(() => {
    disposed = true;
  });

  const [authFailed, setAuthFailed] = createSignal(false);

  const runtime: PlanningSliceRuntime = {
    transport,
    isDisposed: () => disposed,
    identityEpoch: () => identityEpoch,
    authFailed,
    onUnauthorized: handleUnauthorized,
  };

  // ---------------------------------------------------------------------------
  // Projects & Memberships Slice
  // ---------------------------------------------------------------------------
  const [projectsStore, setProjectsStore] = createStore<PlanningProjectsSnapshot>({
    projects: [],
    memberships: [],
  });
  let backgroundSeq = 0;
  const pendingBackgrounds = new Map<string, PendingBackgroundEntry>();

  function applyPendingBackgrounds(projects: PlanningProject[]): PlanningProject[] {
    if (pendingBackgrounds.size === 0) return projects;
    return projects.map((project) => {
      const pending = pendingBackgrounds.get(project.id);
      return pending ? { ...project, desktopBackgroundKey: pending.key } : project;
    });
  }

  const projectsSlice = createAbortableSlice<string, PlanningProjectsSnapshot>({
    runtime,
    initialParams: () => SYSTEM_SCOPE_PROJECT_ID,
    keyOf: (id) => id,
    cloneParams: (id) => id,
    readSource: () => ({
      projectId: SYSTEM_SCOPE_PROJECT_ID,
      scope: "projects",
      resourceId: SYSTEM_SCOPE_PROJECT_ID,
    }),
    fetch: (_id, signal) => transport().listProjects(signal),
    onData: (_id, data) => {
      setProjectsStore(
        reconcile(
          {
            projects: applyPendingBackgrounds(data.projects),
            memberships: data.memberships,
          },
          planningRowKey,
        ),
      );
      return true;
    },
    onClear: () => setProjectsStore(reconcile(EMPTY_PROJECTS, planningRowKey)),
    onParamsChange: (previous, _target, controls) => {
      if (previous === null && !controls.observed) controls.refresh();
    },
  });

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
  const boardCache = new Map<
    string,
    { snapshot: PlanningProjectBoardSnapshot; updatedAt: number }
  >();
  const boardGate = createMutationGate((projectId) => {
    if (untrack(boardSlice.activeParams)?.projectId === projectId) boardSlice.refreshIfActive();
  });

  const boardSlice = createAbortableSlice<
    PlanningBoardQueryParams,
    PlanningProjectBoardSnapshot,
    number
  >({
    runtime,
    keyOf: (target) => target.projectId,
    cloneParams: (target) => ({ ...target }),
    readSource: (target) => ({
      projectId: target.projectId,
      scope: "planning",
      resourceId: target.projectId,
    }),
    beforeFetch: (target) => boardGate.epoch(target.projectId),
    fetch: (target, signal) => transport().getProjectBoard(target, signal),
    onData: (target, data, startEpoch) => {
      if (boardGate.deferIfStale(target.projectId, startEpoch)) return false;
      setBoardStore(reconcile(data, planningRowKey));
      boardCache.set(target.projectId, { snapshot: data, updatedAt: Date.now() });
      return true;
    },
    onClear: () => setBoardStore(reconcile(EMPTY_BOARD, planningRowKey)),
    onParamsChange: (previous, target, controls) => {
      if (previous?.projectId !== target.projectId) {
        controls.cancelIfKeyDiffers(target.projectId);
        controls.setError(undefined);
        const cached = boardCache.get(target.projectId);
        if (cached) {
          setBoardStore(reconcile(cached.snapshot, planningRowKey));
          controls.setStatus("refreshing");
        } else {
          setBoardStore(reconcile(EMPTY_BOARD, planningRowKey));
          controls.setStatus("loading");
        }
        if (!controls.observed) controls.refresh();
        return;
      }
      if (
        previous &&
        (previous.activeLimit !== target.activeLimit ||
          previous.historyLimit !== target.historyLimit)
      ) {
        controls.markRefreshing();
        controls.setError(undefined);
        controls.refresh();
      }
    },
  });

  const boardPreload = createSpeculativePreload({
    runtime,
    cache: boardCache,
    fetch: (projectId) =>
      transport().getProjectBoard({ projectId, activeLimit: 201, historyLimit: 51 }),
  });

  function persistCurrentBoardSnapshot(projectId: string) {
    if (untrack(boardSlice.activeParams)?.projectId !== projectId) return;
    const data = structuredClone(snapshot(boardStore));
    boardCache.set(projectId, { snapshot: data, updatedAt: Date.now() });
  }

  // ---------------------------------------------------------------------------
  // Trash, Find Tickets, and Knowledge Slices
  // ---------------------------------------------------------------------------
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
    pendingBackgrounds.clear();
    boardCache.clear();
    boardPreload.clear();
    boardGate.clear();

    projectsSlice.reset();
    boardSlice.reset();
    trashSlice.reset();
    findSlice.reset();
    knowledgeSlices.reset();
  }

  function handleUnauthorized() {
    setAuthFailed(true);
    clearAllState();
    readConnection.markNeedsAuth();
  }

  let lastUserId = props.userId;
  createChangeEffect(
    () => props.userId,
    (nextUserId) => {
      if (nextUserId === lastUserId) return;
      lastUserId = nextUserId;
      const wasAuthFailed = untrack(authFailed);
      setAuthFailed(false);
      clearAllState();
      if (!wasAuthFailed) {
        projectsSlice.refreshIfActive();
        boardSlice.refreshIfActive();
        trashSlice.refreshIfActive();
        findSlice.refreshIfActive();
        knowledgeSlices.refreshIfActive();
      }
    },
  );

  // ---------------------------------------------------------------------------
  // Optimistic Mutators & Client Surface
  // ---------------------------------------------------------------------------
  const mutate = createPlanningMutators({
    userId: () => props.userId,
    transport,
    onUnauthorized: handleUnauthorized,
    projects: {
      store: projectsStore,
      setStore: setProjectsStore,
      pendingBackgrounds,
      nextBackgroundSeq: () => ++backgroundSeq,
    },
    board: {
      store: boardStore,
      setStore: setBoardStore,
      activeProjectId: () => untrack(boardSlice.activeParams)?.projectId,
      beginMutation: boardGate.begin,
      finishMutation: boardGate.finish,
      persistSnapshot: persistCurrentBoardSnapshot,
    },
    knowledge: knowledgeSlices.mutatorDeps,
  });

  const client: PlanningClient = {
    useProjects() {
      return {
        projects: projectsSlice.result(() => projectsStore.projects),
        memberships: projectsSlice.result(() => projectsStore.memberships),
      };
    },

    useBoard(params) {
      boardSlice.bindParams(params);
      return {
        tickets: boardSlice.result(() => boardStore.activeTickets),
        history: boardSlice.result(() => boardStore.historyTickets),
        prerequisiteTickets: boardSlice.result(() => boardStore.prerequisiteTickets),
        epics: boardSlice.result(() => boardStore.epics),
        dependencies: boardSlice.result(() => boardStore.dependencies),
      };
    },

    useTrash: trashSlice.useSlice,
    useFindTickets: findSlice.useSlice,
    useKnowledgeOutline: knowledgeSlices.useKnowledgeOutline,
    useKnowledgePage: knowledgeSlices.useKnowledgePage,

    preloadProject: boardPreload.preload,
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

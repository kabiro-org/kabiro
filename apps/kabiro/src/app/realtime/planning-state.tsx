import {
  type Accessor,
  createContext,
  createEffect,
  createSignal,
  createStore,
  onCleanup,
  type ParentProps,
  reconcile,
  type StoreSetter,
  untrack,
  useContext,
} from "solid-js";
import type { z } from "zod";
import type {
  assignTicketEpicInput,
  createEpicInput,
  createTicketInput,
  knowledgePageIconInput,
  moveKnowledgePageInput,
  moveTicketInput,
  PlanningDependency,
  PlanningEpic,
  PlanningKnowledgeOutlineSnapshot,
  PlanningKnowledgePage,
  PlanningKnowledgePageOutline,
  PlanningMembership,
  PlanningProject,
  PlanningProjectBoardSnapshot,
  PlanningProjectsSnapshot,
  PlanningTicket,
  PlanningTrashSnapshot,
  projectBackgroundInput,
  ticketDependencyInput,
  updateEpicInput,
} from "../../planning/board/contracts";
import {
  addPlanningTicketDependency,
  assignPlanningTicketEpic,
  createPlanningEpic,
  createPlanningTicket,
  getPlanningBoard,
  getPlanningKnowledgeOutline,
  getPlanningKnowledgePage,
  getPlanningProjects,
  getPlanningTrash,
  movePlanningKnowledgePage,
  movePlanningTicket,
  removePlanningTicketDependency,
  setPlanningKnowledgePageIcon,
  setProjectBackground,
  updatePlanningEpic,
} from "../../platform/server-functions/planning";
import { serverCall } from "../../platform/server-functions/result";
import { plainErrorFor } from "../../shared/command-error";
import {
  createMutationGate,
  createPlanningMutators,
  type PlanningMutators,
} from "./planning-mutators";
import {
  clearLiveQueryCache,
  createChangeEffect,
  createLiveQuery,
  isUnauthorizedError,
  type ReadScope,
  SYSTEM_SCOPE_PROJECT_ID,
  seedLiveQueryCache,
  useKabiroReadConnection,
} from "./reads";

const PRELOAD_FRESH_MS = 30_000;

export type PlanningQueryError = {
  readonly message: string;
  readonly retry?: () => void;
};

export interface PlanningQueryResult<T> {
  readonly data: Accessor<T>;
  readonly loading: Accessor<boolean>;
  readonly error: Accessor<PlanningQueryError | undefined>;
  readonly retry: () => void;
}

export interface PlanningBoardQueryParams {
  readonly projectId: string;
  readonly activeLimit: number;
  readonly historyLimit: number;
}

export interface PlanningTrashQueryParams {
  readonly projectId: string;
  readonly limit: number;
}

export interface PlanningKnowledgePageQueryParams {
  readonly projectId: string;
  readonly pageId: string;
}

const optSignal = (signal?: AbortSignal) => (signal ? { signal } : {});

export const defaultPlanningTransport = {
  listProjects: (signal?: AbortSignal) =>
    serverCall(getPlanningProjects({ ...optSignal(signal), data: [] })),
  getProjectBoard: (input: PlanningBoardQueryParams, signal?: AbortSignal) =>
    serverCall(getPlanningBoard({ ...optSignal(signal), data: [input] })),
  listTrashTickets: (input: PlanningTrashQueryParams, signal?: AbortSignal) =>
    serverCall(getPlanningTrash({ ...optSignal(signal), data: [input] })),
  listKnowledgeOutline: (projectId: string, signal?: AbortSignal) =>
    serverCall(getPlanningKnowledgeOutline({ ...optSignal(signal), data: [projectId] })),
  getKnowledgePage: (projectId: string, pageId: string, signal?: AbortSignal) =>
    serverCall(getPlanningKnowledgePage({ ...optSignal(signal), data: [projectId, pageId] })),
  setProjectBackground: (input: z.input<typeof projectBackgroundInput>) =>
    serverCall(setProjectBackground({ data: [input] })),
  createTicket: (input: z.input<typeof createTicketInput>) =>
    serverCall(createPlanningTicket({ data: [input] })),
  moveTicket: (input: z.input<typeof moveTicketInput>) =>
    serverCall(movePlanningTicket({ data: [input] })),
  assignTicketEpic: (input: z.input<typeof assignTicketEpicInput>) =>
    serverCall(assignPlanningTicketEpic({ data: [input] })),
  createEpic: (input: z.input<typeof createEpicInput>) =>
    serverCall(createPlanningEpic({ data: [input] })),
  updateEpic: (input: z.input<typeof updateEpicInput>) =>
    serverCall(updatePlanningEpic({ data: [input] })),
  addTicketDependency: (input: z.input<typeof ticketDependencyInput>) =>
    serverCall(addPlanningTicketDependency({ data: [input] })),
  removeTicketDependency: (input: z.input<typeof ticketDependencyInput>) =>
    serverCall(removePlanningTicketDependency({ data: [input] })),
  moveKnowledgePage: (input: z.input<typeof moveKnowledgePageInput>) =>
    serverCall(movePlanningKnowledgePage({ data: [input] })),
  setKnowledgePageIcon: (input: z.input<typeof knowledgePageIconInput>) =>
    serverCall(setPlanningKnowledgePageIcon({ data: [input] })),
};

export type PlanningTransport = typeof defaultPlanningTransport;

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

const EMPTY_PROJECTS: PlanningProjectsSnapshot = { projects: [], memberships: [] };
const EMPTY_BOARD: PlanningProjectBoardSnapshot = {
  activeTickets: [],
  historyTickets: [],
  prerequisiteTickets: [],
  epics: [],
  dependencies: [],
};
const EMPTY_OUTLINE: PlanningKnowledgeOutlineSnapshot = { pages: [] };

function planningRowKey(item: unknown): unknown {
  if (!item || typeof item !== "object") return undefined;
  if ("id" in item && typeof item.id === "string") return item.id;
  if ("ticketId" in item && "prerequisiteId" in item) {
    return `${String(item.ticketId)}:${String(item.prerequisiteId)}`;
  }
  if ("projectId" in item && "userId" in item) {
    return `${String(item.projectId)}:${String(item.userId)}`;
  }
  return undefined;
}

function createBoundLiveSlice<TParams, TData>(options: {
  readonly initialParams?: Accessor<TParams | null>;
  readonly authFailed: Accessor<boolean>;
  readonly onUnauthorized: () => void;
  readonly readSource: (params: TParams) => ReadScope;
  readonly fetch: (params: TParams, signal?: AbortSignal) => Promise<TData>;
  readonly staleCacheKey: (params: TParams) => string | undefined;
  readonly shouldRefresh?: (params: TParams) => boolean;
}) {
  const [paramsRef, setParamsRef] = createSignal<
    { readonly read: Accessor<TParams | null> } | undefined
  >(options.initialParams ? { read: options.initialParams } : undefined);

  const scope = (): TParams | undefined =>
    options.authFailed() ? undefined : (paramsRef()?.read() ?? undefined);

  const query = createLiveQuery<TData, TParams>({
    scope,
    readSource: options.readSource,
    fetch: options.fetch,
    staleCacheKey: options.staleCacheKey,
    ...(options.shouldRefresh
      ? {
          shouldRefresh: () => {
            const current = untrack(scope);
            return current === undefined ? true : (options.shouldRefresh?.(current) ?? true);
          },
        }
      : {}),
    fallbackError: "Unable to load planning data.",
    formatError: plainErrorFor,
    onError: (cause) => {
      if (isUnauthorizedError(cause)) options.onUnauthorized();
    },
  });

  const retry = () => {
    void query.reload();
  };

  function bindParams(params: Accessor<TParams | null>) {
    const ref = { read: params };
    setParamsRef(ref);
    onCleanup(() => {
      if (untrack(paramsRef) === ref) setParamsRef(undefined);
    });
  }

  function result<TResult>(
    readData: (value: TData) => TResult,
  ): PlanningQueryResult<TResult | undefined> {
    return {
      data: () => {
        const value = query.data();
        return value !== undefined ? readData(value) : undefined;
      },
      loading: () => {
        if (scope() === undefined) return true;
        return query.loading() || (query.data() === undefined && !query.error());
      },
      error: () => {
        if (scope() === undefined) return undefined;
        const message = query.error();
        return message ? { message, retry } : undefined;
      },
      retry,
    };
  }

  return {
    scope,
    query,
    bindParams,
    result,
    refreshIfActive() {
      if (untrack(scope) !== undefined) void query.reload();
    },
    reset() {
      query.mutate(undefined);
    },
  };
}

function createStoreBackedSlice<TParams, TData extends object>(
  options: Parameters<typeof createBoundLiveSlice<TParams, TData>>[0] & {
    readonly empty: TData;
    readonly store: readonly [TData, StoreSetter<TData>];
  },
) {
  const slice = createBoundLiveSlice<TParams, TData>(options);
  const [store, setStore] = options.store;

  createEffect(slice.query.data, (next) => {
    setStore(reconcile(next ?? options.empty, planningRowKey));
  });

  function mutate(next: TData) {
    slice.query.mutate(next);
    setStore(reconcile(next, planningRowKey));
  }

  function reset() {
    slice.reset();
    setStore(reconcile(options.empty, planningRowKey));
  }

  return {
    ...slice,
    store,
    mutate,
    reset,
    result: <TResult,>(readStore: (s: TData) => TResult) => slice.result(() => readStore(store)),
  };
}

const PlanningContext = createContext<PlanningClient | null>(null);

export function PlanningProvider(props: PlanningProviderProps) {
  const readConnection = useKabiroReadConnection();
  const transport = () => props.transport ?? defaultPlanningTransport;
  const [authFailed, setAuthFailed] = createSignal(false);

  let disposed = false;
  let identityEpoch = 0;
  onCleanup(() => {
    disposed = true;
  });

  const projectsGate = createMutationGate(() => projectsSlice.refreshIfActive());
  const boardGate = createMutationGate((projectId) => {
    if (untrack(boardSlice.scope)?.projectId === projectId) boardSlice.refreshIfActive();
  });
  const knowledgeGate = createMutationGate((projectId) => {
    if (untrack(outlineSlice.scope) === projectId) outlineSlice.refreshIfActive();
    if (untrack(pageSlice.scope)?.projectId === projectId) pageSlice.refreshIfActive();
  });

  const projectsSlice = createStoreBackedSlice<string, PlanningProjectsSnapshot>({
    initialParams: () => SYSTEM_SCOPE_PROJECT_ID,
    authFailed,
    onUnauthorized: handleUnauthorized,
    empty: EMPTY_PROJECTS,
    store: createStore<PlanningProjectsSnapshot>(structuredClone(EMPTY_PROJECTS)),
    readSource: () => ({
      projectId: SYSTEM_SCOPE_PROJECT_ID,
      scope: "projects",
      resourceId: SYSTEM_SCOPE_PROJECT_ID,
    }),
    fetch: (_id, signal) => transport().listProjects(signal),
    staleCacheKey: () => `planning:projects:${props.userId}`,
    shouldRefresh: () => projectsGate.shouldRefresh("*"),
  });

  const boardSlice = createStoreBackedSlice<PlanningBoardQueryParams, PlanningProjectBoardSnapshot>(
    {
      authFailed,
      onUnauthorized: handleUnauthorized,
      empty: EMPTY_BOARD,
      store: createStore<PlanningProjectBoardSnapshot>(structuredClone(EMPTY_BOARD)),
      readSource: (target) => ({
        projectId: target.projectId,
        scope: "planning",
        resourceId: target.projectId,
      }),
      fetch: (target, signal) => transport().getProjectBoard(target, signal),
      staleCacheKey: (target) => `planning:board:${props.userId}:${target.projectId}`,
      shouldRefresh: (target) => boardGate.shouldRefresh(target.projectId),
    },
  );

  const trashSlice = createBoundLiveSlice<PlanningTrashQueryParams, PlanningTrashSnapshot>({
    authFailed,
    onUnauthorized: handleUnauthorized,
    readSource: (target) => ({
      projectId: target.projectId,
      scope: "planning",
      resourceId: target.projectId,
    }),
    fetch: (target, signal) => transport().listTrashTickets(target, signal),
    staleCacheKey: () => undefined,
  });

  const outlineSlice = createStoreBackedSlice<string, PlanningKnowledgeOutlineSnapshot>({
    authFailed,
    onUnauthorized: handleUnauthorized,
    empty: EMPTY_OUTLINE,
    store: createStore<PlanningKnowledgeOutlineSnapshot>(structuredClone(EMPTY_OUTLINE)),
    readSource: (projectId) => ({ projectId, scope: "knowledge", resourceId: projectId }),
    fetch: (projectId, signal) => transport().listKnowledgeOutline(projectId, signal),
    staleCacheKey: (projectId) => `planning:outline:${props.userId}:${projectId}`,
    shouldRefresh: (projectId) => knowledgeGate.shouldRefresh(projectId),
  });

  const pageSlice = createBoundLiveSlice<
    PlanningKnowledgePageQueryParams,
    PlanningKnowledgePage | null
  >({
    authFailed,
    onUnauthorized: handleUnauthorized,
    readSource: (target) => ({
      projectId: target.projectId,
      scope: "knowledge",
      resourceId: target.projectId,
    }),
    fetch: (target, signal) =>
      transport().getKnowledgePage(target.projectId, target.pageId, signal),
    staleCacheKey: (target) => `planning:page:${props.userId}:${target.projectId}:${target.pageId}`,
    shouldRefresh: (target) => knowledgeGate.shouldRefresh(target.projectId),
  });

  const preloadedAt = new Map<string, number>();
  const preloading = new Set<string>();

  function preloadToCache<T>(cacheKey: string, load: () => Promise<T>) {
    if (disposed || untrack(authFailed) || preloading.has(cacheKey)) return;
    const cachedAt = preloadedAt.get(cacheKey);
    if (cachedAt !== undefined && Date.now() - cachedAt < PRELOAD_FRESH_MS) return;
    const epoch = identityEpoch;
    preloading.add(cacheKey);
    void load()
      .then((data) => {
        if (disposed || epoch !== identityEpoch || untrack(authFailed)) return;
        seedLiveQueryCache(cacheKey, data);
        preloadedAt.set(cacheKey, Date.now());
      })
      .catch(() => {
        // Preloads are speculative and stay silent on failure.
      })
      .finally(() => {
        preloading.delete(cacheKey);
      });
  }

  function clearAllState() {
    identityEpoch += 1;
    preloadedAt.clear();
    preloading.clear();
    projectsGate.clear();
    boardGate.clear();
    knowledgeGate.clear();
    clearLiveQueryCache();
    projectsSlice.reset();
    boardSlice.reset();
    trashSlice.reset();
    outlineSlice.reset();
    pageSlice.reset();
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
        outlineSlice.refreshIfActive();
        pageSlice.refreshIfActive();
      }
    },
  );

  const mutate = createPlanningMutators({
    transport,
    onUnauthorized: handleUnauthorized,
    projects: {
      read: projectsSlice.query.data,
      mutate: projectsSlice.mutate,
      gate: projectsGate,
    },
    board: {
      read: boardSlice.query.data,
      mutate: boardSlice.mutate,
      activeProjectId: () => boardSlice.scope()?.projectId,
      gate: boardGate,
    },
    knowledge: {
      outline: {
        read: outlineSlice.query.data,
        mutate: outlineSlice.mutate,
        activeProjectId: outlineSlice.scope,
      },
      page: {
        read: pageSlice.query.data,
        mutate: pageSlice.query.mutate,
        activeProjectId: () => pageSlice.scope()?.projectId,
      },
      gate: knowledgeGate,
    },
  });

  const client: PlanningClient = {
    useProjects() {
      return {
        projects: projectsSlice.result((s) => s.projects),
        memberships: projectsSlice.result((s) => s.memberships),
      };
    },
    useBoard(params) {
      boardSlice.bindParams(params);
      return {
        tickets: boardSlice.result((s) => s.activeTickets),
        history: boardSlice.result((s) => s.historyTickets),
        prerequisiteTickets: boardSlice.result((s) => s.prerequisiteTickets),
        epics: boardSlice.result((s) => s.epics),
        dependencies: boardSlice.result((s) => s.dependencies),
      };
    },
    useTrash(params) {
      trashSlice.bindParams(params);
      return trashSlice.result((data) => data.tickets);
    },
    useKnowledgeOutline(projectId) {
      outlineSlice.bindParams(projectId);
      return outlineSlice.result((s) => s.pages);
    },
    useKnowledgePage(params) {
      pageSlice.bindParams(params);
      return pageSlice.result((data) => data ?? undefined);
    },
    preloadProject(projectId) {
      if (!projectId) return;
      preloadToCache(`planning:board:${props.userId}:${projectId}`, () =>
        transport().getProjectBoard({ projectId, activeLimit: 201, historyLimit: 51 }),
      );
    },
    preloadKnowledgeOutline(projectId) {
      if (!projectId) return;
      preloadToCache(`planning:outline:${props.userId}:${projectId}`, () =>
        transport().listKnowledgeOutline(projectId),
      );
    },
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

import {
  type Accessor,
  createContext,
  createSignal,
  onCleanup,
  type ParentProps,
  untrack,
  useContext,
} from "solid-js";
import type { z } from "zod";
import { knowledgePageIconInput, moveKnowledgePageInput, movePageOrder } from "#domain/knowledge";
import {
  assignTicketEpicInput,
  createEpicInput,
  createTicketInput,
  dependencyWouldCycle,
  moveTicketInput,
  projectBackgroundInput,
  ticketDependencyInput,
  updateEpicInput,
} from "#domain/ticket";
import type {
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
import { plainErrorFor } from "../../shared/command-error";
import type { BootstrapInitialBoard } from "../bootstrap/contracts";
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

const BOOTSTRAP_SEED_FRESH_MS = 10_000;

export type PlanningQueryError = { readonly message: string; readonly retry?: () => void };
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
  listProjects: (signal?: AbortSignal) => getPlanningProjects({ ...optSignal(signal), data: [] }),
  getProjectBoard: (input: PlanningBoardQueryParams, signal?: AbortSignal) =>
    getPlanningBoard({ ...optSignal(signal), data: [input] }),
  listTrashTickets: (input: PlanningTrashQueryParams, signal?: AbortSignal) =>
    getPlanningTrash({ ...optSignal(signal), data: [input] }),
  listKnowledgeOutline: (projectId: string, signal?: AbortSignal) =>
    getPlanningKnowledgeOutline({ ...optSignal(signal), data: [projectId] }),
  getKnowledgePage: (projectId: string, pageId: string, signal?: AbortSignal) =>
    getPlanningKnowledgePage({ ...optSignal(signal), data: [projectId, pageId] }),
  setProjectBackground: (input: z.input<typeof projectBackgroundInput>) =>
    setProjectBackground({ data: [input] }),
  createTicket: (input: z.input<typeof createTicketInput>) =>
    createPlanningTicket({ data: [input] }),
  moveTicket: (input: z.input<typeof moveTicketInput>) => movePlanningTicket({ data: [input] }),
  assignTicketEpic: (input: z.input<typeof assignTicketEpicInput>) =>
    assignPlanningTicketEpic({ data: [input] }),
  createEpic: (input: z.input<typeof createEpicInput>) => createPlanningEpic({ data: [input] }),
  updateEpic: (input: z.input<typeof updateEpicInput>) => updatePlanningEpic({ data: [input] }),
  addTicketDependency: (input: z.input<typeof ticketDependencyInput>) =>
    addPlanningTicketDependency({ data: [input] }),
  removeTicketDependency: (input: z.input<typeof ticketDependencyInput>) =>
    removePlanningTicketDependency({ data: [input] }),
  moveKnowledgePage: (input: z.input<typeof moveKnowledgePageInput>) =>
    movePlanningKnowledgePage({ data: [input] }),
  setKnowledgePageIcon: (input: z.input<typeof knowledgePageIconInput>) =>
    setPlanningKnowledgePageIcon({ data: [input] }),
};

export type PlanningTransport = typeof defaultPlanningTransport;

export interface PlanningMutators {
  readonly projects: { readonly setBackground: PlanningTransport["setProjectBackground"] };
  readonly tickets: {
    readonly create: PlanningTransport["createTicket"];
    readonly move: PlanningTransport["moveTicket"];
    readonly assignEpic: PlanningTransport["assignTicketEpic"];
  };
  readonly epics: {
    readonly create: PlanningTransport["createEpic"];
    readonly update: PlanningTransport["updateEpic"];
  };
  readonly dependencies: {
    readonly add: PlanningTransport["addTicketDependency"];
    readonly remove: PlanningTransport["removeTicketDependency"];
  };
  readonly knowledge: {
    readonly move: PlanningTransport["moveKnowledgePage"];
    readonly setIcon: PlanningTransport["setKnowledgePageIcon"];
  };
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

function createPlanningSlice<TParams, TData>(options: {
  readonly initialParams?: Accessor<TParams | null>;
  readonly authFailed: Accessor<boolean>;
  readonly onUnauthorized: () => void;
  readonly readSource: (params: TParams) => ReadScope;
  readonly fetch: (params: TParams, signal?: AbortSignal) => Promise<TData>;
  readonly staleCacheKey: (params: TParams) => string | undefined;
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
    fallbackError: "Unable to load planning data.",
    formatError: plainErrorFor,
    onError: (cause) => {
      if (isUnauthorizedError(cause)) options.onUnauthorized();
    },
  });

  const retry = () => void query.reload();

  return {
    scope,
    query,
    bindParams(params: Accessor<TParams | null>) {
      const ref = { read: params };
      setParamsRef(ref);
      onCleanup(() => {
        if (untrack(paramsRef) === ref) setParamsRef(undefined);
      });
    },
    result: <TResult,>(
      readData: (value: TData) => TResult,
    ): PlanningQueryResult<TResult | undefined> => ({
      data: () => {
        const value = query.data();
        return value !== undefined ? readData(value) : undefined;
      },
      loading: () =>
        scope() === undefined
          ? true
          : query.loading() || (query.data() === undefined && !query.error()),
      error: () => {
        if (scope() === undefined) return undefined;
        const message = query.error();
        return message ? { message, retry } : undefined;
      },
      retry,
    }),
    refreshIfActive: () => {
      if (untrack(scope) !== undefined) void query.reload();
    },
    reset: () => query.mutate(undefined),
  };
}

function upsertTicket(
  board: PlanningProjectBoardSnapshot,
  ticket: PlanningTicket,
): PlanningProjectBoardSnapshot {
  const inHistory = ticket.state === "done" || ticket.state === "cancelled";
  const without = (list: readonly PlanningTicket[]) => list.filter((t) => t.id !== ticket.id);
  const put = (list: readonly PlanningTicket[]) => {
    const idx = list.findIndex((t) => t.id === ticket.id);
    return idx >= 0 ? list.map((t, i) => (i === idx ? ticket : t)) : [ticket, ...list];
  };
  return {
    ...board,
    activeTickets: inHistory ? without(board.activeTickets) : put(board.activeTickets),
    historyTickets: inHistory ? put(board.historyTickets) : without(board.historyTickets),
    prerequisiteTickets: board.prerequisiteTickets.map((t) => (t.id === ticket.id ? ticket : t)),
  };
}

function setTicketVersion(
  board: PlanningProjectBoardSnapshot,
  ticketId: string,
  version: number,
): PlanningProjectBoardSnapshot {
  const now = Date.now();
  const bump = (list: readonly PlanningTicket[]) =>
    list.map((t) => (t.id === ticketId ? { ...t, version, updatedAt: now } : t));
  return {
    ...board,
    activeTickets: bump(board.activeTickets),
    historyTickets: bump(board.historyTickets),
    prerequisiteTickets: bump(board.prerequisiteTickets),
  };
}

const PlanningContext = createContext<PlanningClient>();

export function PlanningProvider(
  props: ParentProps & {
    readonly userId: string;
    readonly transport?: PlanningTransport;
    readonly initialProjects?: PlanningProjectsSnapshot | undefined;
    readonly initialBoard?: BootstrapInitialBoard | undefined;
  },
) {
  const readConnection = useKabiroReadConnection();
  const transport = () => props.transport ?? defaultPlanningTransport;
  const [authFailed, setAuthFailed] = createSignal(false);

  const initialUserId = untrack(() => props.userId);
  const initialProjects = untrack(() => props.initialProjects);
  const initialBoard = untrack(() => props.initialBoard);
  if (initialProjects) {
    seedLiveQueryCache(`planning:projects:${initialUserId}`, initialProjects, {
      freshMs: BOOTSTRAP_SEED_FRESH_MS,
    });
  }
  if (initialBoard) {
    seedLiveQueryCache(
      `planning:board:${initialUserId}:${initialBoard.projectId}`,
      initialBoard.board,
      { freshMs: BOOTSTRAP_SEED_FRESH_MS },
    );
  }

  const authOpts = { authFailed, onUnauthorized: handleUnauthorized };
  const projectsSlice = createPlanningSlice<string, PlanningProjectsSnapshot>({
    ...authOpts,
    initialParams: () => SYSTEM_SCOPE_PROJECT_ID,
    readSource: () => ({
      projectId: SYSTEM_SCOPE_PROJECT_ID,
      scope: "projects",
      resourceId: SYSTEM_SCOPE_PROJECT_ID,
    }),
    fetch: (_id, signal) => transport().listProjects(signal),
    staleCacheKey: () => `planning:projects:${props.userId}`,
  });
  const boardSlice = createPlanningSlice<PlanningBoardQueryParams, PlanningProjectBoardSnapshot>({
    ...authOpts,
    readSource: (t) => ({ projectId: t.projectId, scope: "planning", resourceId: t.projectId }),
    fetch: (t, signal) => transport().getProjectBoard(t, signal),
    staleCacheKey: (t) => `planning:board:${props.userId}:${t.projectId}`,
  });
  const trashSlice = createPlanningSlice<PlanningTrashQueryParams, PlanningTrashSnapshot>({
    ...authOpts,
    readSource: (t) => ({ projectId: t.projectId, scope: "planning", resourceId: t.projectId }),
    fetch: (t, signal) => transport().listTrashTickets(t, signal),
    staleCacheKey: () => undefined,
  });
  const outlineSlice = createPlanningSlice<string, PlanningKnowledgeOutlineSnapshot>({
    ...authOpts,
    readSource: (projectId) => ({ projectId, scope: "knowledge", resourceId: projectId }),
    fetch: (projectId, signal) => transport().listKnowledgeOutline(projectId, signal),
    staleCacheKey: (projectId) => `planning:outline:${props.userId}:${projectId}`,
  });
  const pageSlice = createPlanningSlice<
    PlanningKnowledgePageQueryParams,
    PlanningKnowledgePage | null
  >({
    ...authOpts,
    readSource: (t) => ({ projectId: t.projectId, scope: "knowledge", resourceId: t.projectId }),
    fetch: (t, signal) => transport().getKnowledgePage(t.projectId, t.pageId, signal),
    staleCacheKey: (t) => `planning:page:${props.userId}:${t.projectId}:${t.pageId}`,
  });

  const allSlices = [projectsSlice, boardSlice, trashSlice, outlineSlice, pageSlice];

  function clearAllState() {
    clearLiveQueryCache();
    for (const slice of allSlices) slice.reset();
  }

  function handleUnauthorized() {
    setAuthFailed(true);
    clearAllState();
    readConnection.markNeedsAuth();
  }

  createChangeEffect(
    () => props.userId,
    () => {
      const wasAuthFailed = untrack(authFailed);
      setAuthFailed(false);
      clearAllState();
      if (!wasAuthFailed) for (const slice of allSlices) slice.refreshIfActive();
    },
    { defer: true },
  );

  async function runMutation<T>(execute: () => Promise<T>, rollback?: () => void): Promise<T> {
    try {
      return await execute();
    } catch (cause) {
      if (isUnauthorizedError(cause)) handleUnauthorized();
      else rollback?.();
      throw cause;
    }
  }

  const patchBoard = (
    projectId: string,
    update: (board: PlanningProjectBoardSnapshot) => PlanningProjectBoardSnapshot,
  ) => {
    if (untrack(boardSlice.scope)?.projectId !== projectId) return;
    const cur = untrack(boardSlice.query.data);
    if (cur) boardSlice.query.mutate(update(cur));
  };

  const patchKnowledge = (
    projectId: string,
    pageId: string,
    fields: Partial<Pick<PlanningKnowledgePage, "parentId" | "icon" | "version">>,
  ) => {
    if (untrack(outlineSlice.scope) === projectId) {
      const cur = untrack(outlineSlice.query.data);
      if (cur) {
        outlineSlice.query.mutate({
          pages: cur.pages.map((p) => (p.id === pageId ? { ...p, ...fields } : p)),
        });
      }
    }
    if (untrack(pageSlice.scope)?.projectId === projectId) {
      const cur = untrack(pageSlice.query.data);
      if (cur?.id === pageId) pageSlice.query.mutate({ ...cur, ...fields });
    }
  };

  const mutate: PlanningMutators = {
    projects: {
      setBackground: (raw) => {
        const args = projectBackgroundInput.parse(raw);
        const prev = untrack(projectsSlice.query.data);
        if (prev) {
          projectsSlice.query.mutate({
            ...prev,
            projects: prev.projects.map((p) =>
              p.id === args.projectId
                ? { ...p, desktopBackgroundKey: args.desktopBackgroundKey }
                : p,
            ),
          });
        }
        return runMutation(
          async () => {
            const updated = await transport().setProjectBackground(args);
            const cur = untrack(projectsSlice.query.data);
            if (cur) {
              projectsSlice.query.mutate({
                ...cur,
                projects: cur.projects.map((p) => (p.id === updated.id ? updated : p)),
              });
            }
            return updated;
          },
          () => prev && projectsSlice.query.mutate(prev),
        );
      },
    },
    tickets: {
      create: (raw) => {
        const args = createTicketInput.parse(raw);
        return runMutation(async () => {
          const created = await transport().createTicket(args);
          patchBoard(args.projectId, (b) => upsertTicket(b, created));
          return created;
        });
      },
      move: (raw) => {
        const args = moveTicketInput.parse(raw);
        const before =
          untrack(boardSlice.scope)?.projectId === args.projectId
            ? untrack(boardSlice.query.data)
            : undefined;
        const found =
          before?.activeTickets.find((t) => t.id === args.ticketId) ??
          before?.historyTickets.find((t) => t.id === args.ticketId);
        if (before && found) {
          boardSlice.query.mutate(
            upsertTicket(before, {
              ...found,
              state: args.state,
              version: args.expectedVersion + 1,
              updatedAt: Date.now(),
            }),
          );
        }
        return runMutation(
          async () => {
            const updated = await transport().moveTicket(args);
            patchBoard(args.projectId, (b) => upsertTicket(b, updated));
            return updated;
          },
          () =>
            before &&
            untrack(boardSlice.scope)?.projectId === args.projectId &&
            boardSlice.query.mutate(before),
        );
      },
      assignEpic: (raw) => {
        const args = assignTicketEpicInput.parse(raw);
        return runMutation(async () => {
          const updated = await transport().assignTicketEpic(args);
          patchBoard(args.projectId, (b) => upsertTicket(b, updated));
          return updated;
        });
      },
    },
    epics: {
      create: (raw) => {
        const args = createEpicInput.parse(raw);
        return runMutation(async () => {
          const created = await transport().createEpic(args);
          patchBoard(args.projectId, (b) => ({
            ...b,
            epics: [...b.epics.filter((e) => e.id !== created.id), created].sort((a, b) =>
              a.title.localeCompare(b.title),
            ),
          }));
          return created;
        });
      },
      update: (raw) => {
        const args = updateEpicInput.parse(raw);
        return runMutation(async () => {
          const updated = await transport().updateEpic(args);
          patchBoard(args.projectId, (b) => ({
            ...b,
            epics: b.epics
              .map((e) => (e.id === updated.id ? updated : e))
              .sort((a, b) => a.title.localeCompare(b.title)),
          }));
          return updated;
        });
      },
    },
    dependencies: {
      add: (raw) => {
        const args = ticketDependencyInput.parse(raw);
        return runMutation(async () => {
          if (untrack(boardSlice.scope)?.projectId === args.projectId) {
            const edges = untrack(boardSlice.query.data)?.dependencies ?? [];
            if (
              edges.some(
                (e) => e.ticketId === args.ticketId && e.prerequisiteId === args.prerequisiteId,
              )
            )
              throw new Error("This prerequisite is already linked");
            if (dependencyWouldCycle(edges, args.ticketId, args.prerequisiteId))
              throw new Error("Ticket dependencies cannot contain a cycle");
          }
          const result = await transport().addTicketDependency(args);
          patchBoard(args.projectId, (b) => {
            const known =
              b.activeTickets.find((t) => t.id === args.prerequisiteId) ??
              b.historyTickets.find((t) => t.id === args.prerequisiteId);
            const next = setTicketVersion(b, args.ticketId, result.version);
            return {
              ...next,
              dependencies: [
                ...next.dependencies.filter(
                  (e) =>
                    !(
                      e.ticketId === result.dependency.ticketId &&
                      e.prerequisiteId === result.dependency.prerequisiteId
                    ),
                ),
                result.dependency,
              ],
              prerequisiteTickets:
                known && !next.prerequisiteTickets.some((t) => t.id === args.prerequisiteId)
                  ? [...next.prerequisiteTickets, known]
                  : next.prerequisiteTickets,
            };
          });
          return result;
        });
      },
      remove: (raw) => {
        const args = ticketDependencyInput.parse(raw);
        return runMutation(async () => {
          const result = await transport().removeTicketDependency(args);
          patchBoard(args.projectId, (b) => ({
            ...setTicketVersion(b, args.ticketId, result.version),
            dependencies: b.dependencies.filter(
              (e) =>
                !(e.ticketId === result.ticketId && e.prerequisiteId === result.prerequisiteId),
            ),
          }));
          return result;
        });
      },
    },
    knowledge: {
      move: (raw) => {
        const args = moveKnowledgePageInput.parse(raw);
        const prevOutline =
          untrack(outlineSlice.scope) === args.projectId
            ? untrack(outlineSlice.query.data)
            : undefined;
        const prevPage =
          untrack(pageSlice.scope)?.projectId === args.projectId
            ? untrack(pageSlice.query.data)
            : undefined;
        if (prevOutline) {
          const order = new Map(
            movePageOrder(prevOutline.pages, args.pageId, args.parentId, args.beforeId).map(
              (id, i) => [id, i],
            ),
          );
          outlineSlice.query.mutate({
            pages: prevOutline.pages.map((p) => {
              const sortOrder = order.get(p.id);
              return sortOrder !== undefined ? { ...p, parentId: args.parentId, sortOrder } : p;
            }),
          });
          const nextOrder = prevPage ? order.get(prevPage.id) : undefined;
          if (prevPage && nextOrder !== undefined) {
            pageSlice.query.mutate({ ...prevPage, parentId: args.parentId, sortOrder: nextOrder });
          }
        }
        return runMutation(
          async () => {
            const result = await transport().moveKnowledgePage(args);
            patchKnowledge(args.projectId, result.pageId, {
              parentId: result.parentId,
              version: result.version,
            });
            outlineSlice.refreshIfActive();
            return result;
          },
          () => {
            if (prevOutline && untrack(outlineSlice.scope) === args.projectId) {
              outlineSlice.query.mutate(prevOutline);
            }
            if (prevPage !== undefined && untrack(pageSlice.scope)?.projectId === args.projectId) {
              pageSlice.query.mutate(prevPage);
            }
          },
        );
      },
      setIcon: (raw) => {
        const args = knowledgePageIconInput.parse(raw);
        return runMutation(async () => {
          const result = await transport().setKnowledgePageIcon(args);
          patchKnowledge(args.projectId, result.pageId, {
            icon: result.icon,
            version: result.version,
          });
          return result;
        });
      },
    },
  };

  const client: PlanningClient = {
    useProjects: () => ({
      projects: projectsSlice.result((s) => s.projects),
      memberships: projectsSlice.result((s) => s.memberships),
    }),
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
    // Stage 2 compatibility no-ops (planning/** still references these).
    preloadProject() {},
    preloadKnowledgeOutline() {},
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
  return useContext(PlanningContext);
}

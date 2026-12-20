import { action, untrack } from "solid-js";
import type { z } from "zod";
import {
  type knowledgePageIconInput,
  type moveKnowledgePageInput,
  movePageOrder,
} from "#domain/knowledge";
import {
  type assignTicketEpicInput,
  type createEpicInput,
  type createTicketInput,
  dependencyWouldCycle,
  type moveTicketInput,
  type projectBackgroundInput,
  type ticketDependencyInput,
  type updateEpicInput,
} from "#domain/ticket";
import type {
  PlanningKnowledgeOutlineSnapshot,
  PlanningKnowledgePage,
  PlanningProjectBoardSnapshot,
  PlanningProjectsSnapshot,
  PlanningTicket,
} from "../../planning/board/contracts";
import {
  addPlanningTicketDependency,
  assignPlanningTicketEpic,
  createPlanningEpic,
  createPlanningTicket,
  movePlanningKnowledgePage,
  movePlanningTicket,
  removePlanningTicketDependency,
  setPlanningKnowledgePageIcon,
  setProjectBackground,
  updatePlanningEpic,
} from "../../platform/server-functions/planning";
import type { BootstrapInitialBoard } from "../bootstrap/contracts";
import { queryKeys } from "./query-keys";
import type { AsyncRead, PreloadStore } from "./reads";

const FRESH_MS = 10_000;

export function seedBootstrapPlanningPreloads(
  preloads: PreloadStore,
  userId: string,
  projects?: PlanningProjectsSnapshot,
  board?: BootstrapInitialBoard,
  options?: { readonly onlyIfMissing?: boolean },
): void {
  const seed = (key: string, value: unknown) => {
    if (!options?.onlyIfMissing || !preloads.has(key)) preloads.seed(key, value, FRESH_MS);
  };
  if (projects) seed(queryKeys.planningProjects(userId), projects);
  if (board) seed(queryKeys.planningBoard(userId, board.projectId), board.board);
}

type OptimisticCell<T> = Pick<AsyncRead<T>, "data" | "mutate" | "optimistic"> & {
  reload?: () => Promise<void>;
};

const patchCell = <T>(cell: OptimisticCell<T>, update: (cur: T) => T) => {
  const cur = untrack(cell.data);
  if (cur !== undefined) cell.mutate(update(cur));
};

const runOptimistic = <T, R>(
  cell: OptimisticCell<T>,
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
    patchCell(cell, (latest) => reconcile(latest, result));
    return result;
  })();

function upsertBoardTicket(
  board: PlanningProjectBoardSnapshot,
  ticket: PlanningTicket,
): PlanningProjectBoardSnapshot {
  const inHistory = ticket.state === "done" || ticket.state === "cancelled";
  const without = (list: readonly PlanningTicket[]) => list.filter((t) => t.id !== ticket.id);
  const put = (list: readonly PlanningTicket[]) =>
    list.some((t) => t.id === ticket.id)
      ? list.map((t) => (t.id === ticket.id ? ticket : t))
      : [ticket, ...list];
  return {
    ...board,
    activeTickets: inHistory ? without(board.activeTickets) : put(board.activeTickets),
    historyTickets: inHistory ? put(board.historyTickets) : without(board.historyTickets),
    prerequisiteTickets: board.prerequisiteTickets.map((t) => (t.id === ticket.id ? ticket : t)),
  };
}

const bumpTicketVersion = (
  board: PlanningProjectBoardSnapshot,
  ticketId: string,
  version: number,
): PlanningProjectBoardSnapshot => {
  const now = Date.now();
  const bump = (list: readonly PlanningTicket[]) =>
    list.map((t) => (t.id === ticketId ? { ...t, version, updatedAt: now } : t));
  return {
    ...board,
    activeTickets: bump(board.activeTickets),
    historyTickets: bump(board.historyTickets),
    prerequisiteTickets: bump(board.prerequisiteTickets),
  };
};

export const optimisticSetProjectBackground = (
  projectsQuery: OptimisticCell<PlanningProjectsSnapshot>,
  args: z.input<typeof projectBackgroundInput>,
  run = (input: z.input<typeof projectBackgroundInput>) => setProjectBackground({ data: input }),
) =>
  runOptimistic(
    projectsQuery,
    (prev) => ({
      ...prev,
      projects: prev.projects.map((p) =>
        p.id === args.projectId ? { ...p, desktopBackgroundKey: args.desktopBackgroundKey } : p,
      ),
    }),
    () => run(args),
    (cur, updated) => ({
      ...cur,
      projects: cur.projects.map((p) => (p.id === updated.id ? updated : p)),
    }),
  );

export const optimisticMoveTicket = (
  boardQuery: OptimisticCell<PlanningProjectBoardSnapshot>,
  args: z.input<typeof moveTicketInput>,
  run = (input: z.input<typeof moveTicketInput>) => movePlanningTicket({ data: input }),
) =>
  runOptimistic(
    boardQuery,
    (before) => {
      const found =
        before.activeTickets.find((t) => t.id === args.ticketId) ??
        before.historyTickets.find((t) => t.id === args.ticketId);
      return found
        ? upsertBoardTicket(before, {
            ...found,
            state: args.state,
            version: args.expectedVersion + 1,
            updatedAt: Date.now(),
          })
        : undefined;
    },
    () => run(args),
    upsertBoardTicket,
  );

const mutateBoardTicket = async (
  boardQuery: OptimisticCell<PlanningProjectBoardSnapshot>,
  run: () => Promise<PlanningTicket>,
) => {
  const ticket = await run();
  patchCell(boardQuery, (b) => upsertBoardTicket(b, ticket));
  return ticket;
};

export const createBoardTicket = (
  boardQuery: OptimisticCell<PlanningProjectBoardSnapshot>,
  args: z.input<typeof createTicketInput>,
) => mutateBoardTicket(boardQuery, () => createPlanningTicket({ data: args }));

export const assignBoardTicketEpic = (
  boardQuery: OptimisticCell<PlanningProjectBoardSnapshot>,
  args: z.input<typeof assignTicketEpicInput>,
) => mutateBoardTicket(boardQuery, () => assignPlanningTicketEpic({ data: args }));

export async function saveBoardEpic(
  boardQuery: OptimisticCell<PlanningProjectBoardSnapshot>,
  kind: "create" | "update",
  args: z.input<typeof createEpicInput> | z.input<typeof updateEpicInput>,
) {
  const saved =
    kind === "create"
      ? await createPlanningEpic({ data: args as z.input<typeof createEpicInput> })
      : await updatePlanningEpic({ data: args as z.input<typeof updateEpicInput> });
  patchCell(boardQuery, (b) => ({
    ...b,
    epics: [...b.epics.filter((e) => e.id !== saved.id), saved].sort((a, x) =>
      a.title.localeCompare(x.title),
    ),
  }));
  return saved;
}

export async function mutateBoardDependency(
  boardQuery: OptimisticCell<PlanningProjectBoardSnapshot>,
  kind: "add" | "remove",
  args: z.input<typeof ticketDependencyInput>,
  runners?: {
    add?: (
      input: z.input<typeof ticketDependencyInput>,
    ) => ReturnType<typeof addPlanningTicketDependency>;
    remove?: (
      input: z.input<typeof ticketDependencyInput>,
    ) => ReturnType<typeof removePlanningTicketDependency>;
  },
) {
  const sameEdge = (e: { ticketId: string; prerequisiteId: string }) =>
    e.ticketId === args.ticketId && e.prerequisiteId === args.prerequisiteId;
  if (kind === "add") {
    const edges = untrack(boardQuery.data)?.dependencies ?? [];
    if (edges.some(sameEdge)) throw new Error("This prerequisite is already linked");
    if (dependencyWouldCycle(edges, args.ticketId, args.prerequisiteId))
      throw new Error("Ticket dependencies cannot contain a cycle");
    const result = await (runners?.add ?? ((a) => addPlanningTicketDependency({ data: a })))(args);
    patchCell(boardQuery, (b) => {
      const known =
        b.activeTickets.find((t) => t.id === args.prerequisiteId) ??
        b.historyTickets.find((t) => t.id === args.prerequisiteId);
      const next = bumpTicketVersion(b, args.ticketId, result.version);
      return {
        ...next,
        dependencies: [...next.dependencies.filter((e) => !sameEdge(e)), result.dependency],
        prerequisiteTickets:
          known && !next.prerequisiteTickets.some((t) => t.id === args.prerequisiteId)
            ? [...next.prerequisiteTickets, known]
            : next.prerequisiteTickets,
      };
    });
    return result;
  }
  const result = await (runners?.remove ?? ((a) => removePlanningTicketDependency({ data: a })))(
    args,
  );
  patchCell(boardQuery, (b) => ({
    ...bumpTicketVersion(b, args.ticketId, result.version),
    dependencies: b.dependencies.filter((e) => !sameEdge(e)),
  }));
  return result;
}

export const optimisticMoveKnowledgePage = (
  outlineQuery: OptimisticCell<PlanningKnowledgeOutlineSnapshot>,
  pageQuery: OptimisticCell<PlanningKnowledgePage | null>,
  args: z.input<typeof moveKnowledgePageInput>,
  run = (input: z.input<typeof moveKnowledgePageInput>) =>
    movePlanningKnowledgePage({ data: input }),
) =>
  action(async function* () {
    const prevOutline = untrack(outlineQuery.data);
    const prevPage = untrack(pageQuery.data);
    if (prevOutline) {
      const order = new Map(
        movePageOrder(prevOutline.pages, args.pageId, args.parentId, args.beforeId).map((id, i) => [
          id,
          i,
        ]),
      );
      outlineQuery.optimistic({
        pages: prevOutline.pages.map((p) => {
          const sortOrder = order.get(p.id);
          return sortOrder !== undefined ? { ...p, parentId: args.parentId, sortOrder } : p;
        }),
      });
      const nextOrder = prevPage ? order.get(prevPage.id) : undefined;
      if (prevPage && nextOrder !== undefined)
        pageQuery.optimistic({ ...prevPage, parentId: args.parentId, sortOrder: nextOrder });
    }
    const result = await run(args);
    yield;
    patchCell(outlineQuery, (cur) => ({
      pages: cur.pages.map((p) =>
        p.id === result.pageId ? { ...p, parentId: result.parentId, version: result.version } : p,
      ),
    }));
    const curPage = untrack(pageQuery.data);
    if (curPage?.id === result.pageId)
      pageQuery.mutate({ ...curPage, parentId: result.parentId, version: result.version });
    void outlineQuery.reload?.();
    return result;
  })();

export async function updateKnowledgePageIcon(
  outlineQuery: OptimisticCell<PlanningKnowledgeOutlineSnapshot>,
  pageQuery: OptimisticCell<PlanningKnowledgePage | null>,
  args: z.input<typeof knowledgePageIconInput>,
) {
  const result = await setPlanningKnowledgePageIcon({ data: args });
  const fields = { icon: result.icon, version: result.version };
  patchCell(outlineQuery, (cur) => ({
    pages: cur.pages.map((p) => (p.id === result.pageId ? { ...p, ...fields } : p)),
  }));
  const curPage = untrack(pageQuery.data);
  if (curPage?.id === result.pageId) pageQuery.mutate({ ...curPage, ...fields });
  return result;
}

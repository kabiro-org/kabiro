import { type Accessor, untrack } from "solid-js";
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
import type { LiveQueryCache } from "./reads";

const FRESH_MS = 10_000;
type QueryCell<T> = {
  readonly data: Accessor<T | undefined>;
  readonly mutate: (next: T | undefined) => void;
  readonly reload?: () => Promise<void>;
};

const patchCell = <T>(cell: QueryCell<T>, update: (cur: T) => T) => {
  const cur = untrack(cell.data);
  if (cur !== undefined) cell.mutate(update(cur));
};

async function runOptimistic<TState, TResult>(
  cell: QueryCell<TState>,
  optimistic: (prev: TState) => TState | undefined,
  execute: () => Promise<TResult>,
  commit: (cur: TState, result: TResult) => TState,
): Promise<TResult> {
  const prev = untrack(cell.data);
  const next = prev !== undefined ? optimistic(prev) : undefined;
  if (next !== undefined) cell.mutate(next);
  try {
    const result = await execute();
    patchCell(cell, (cur) => commit(cur, result));
    return result;
  } catch (cause) {
    if (next !== undefined && prev !== undefined) {
      if (Object.is(untrack(cell.data), next)) cell.mutate(prev);
      else void cell.reload?.();
    }
    throw cause;
  }
}

export function seedBootstrapPlanningCache(
  cache: LiveQueryCache,
  userId: string,
  projects?: PlanningProjectsSnapshot,
  board?: BootstrapInitialBoard,
): void {
  if (projects) cache.seed(`planning:projects:${userId}`, projects, { freshMs: FRESH_MS });
  if (board)
    cache.seed(`planning:board:${userId}:${board.projectId}`, board.board, {
      freshMs: FRESH_MS,
    });
}

export function upsertBoardTicket(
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

export async function optimisticSetProjectBackground(
  projectsQuery: QueryCell<PlanningProjectsSnapshot>,
  raw: z.input<typeof projectBackgroundInput>,
  run = (args: z.output<typeof projectBackgroundInput>) => setProjectBackground({ data: [args] }),
) {
  const args = projectBackgroundInput.parse(raw);
  return runOptimistic(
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
}

export async function optimisticMoveTicket(
  boardQuery: QueryCell<PlanningProjectBoardSnapshot>,
  raw: z.input<typeof moveTicketInput>,
  run = (args: z.output<typeof moveTicketInput>) => movePlanningTicket({ data: [args] }),
) {
  const args = moveTicketInput.parse(raw);
  return runOptimistic(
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
}

export async function createBoardTicket(
  boardQuery: QueryCell<PlanningProjectBoardSnapshot>,
  raw: z.input<typeof createTicketInput>,
) {
  const created = await createPlanningTicket({ data: [createTicketInput.parse(raw)] });
  patchCell(boardQuery, (b) => upsertBoardTicket(b, created));
  return created;
}

export async function assignBoardTicketEpic(
  boardQuery: QueryCell<PlanningProjectBoardSnapshot>,
  raw: z.input<typeof assignTicketEpicInput>,
) {
  const updated = await assignPlanningTicketEpic({ data: [assignTicketEpicInput.parse(raw)] });
  patchCell(boardQuery, (b) => upsertBoardTicket(b, updated));
  return updated;
}

export async function saveBoardEpic(
  boardQuery: QueryCell<PlanningProjectBoardSnapshot>,
  kind: "create" | "update",
  raw: z.input<typeof createEpicInput> | z.input<typeof updateEpicInput>,
) {
  const saved =
    kind === "create"
      ? await createPlanningEpic({ data: [createEpicInput.parse(raw)] })
      : await updatePlanningEpic({ data: [updateEpicInput.parse(raw)] });
  patchCell(boardQuery, (b) => ({
    ...b,
    epics: [...b.epics.filter((e) => e.id !== saved.id), saved].sort((a, x) =>
      a.title.localeCompare(x.title),
    ),
  }));
  return saved;
}

export async function mutateBoardDependency(
  boardQuery: QueryCell<PlanningProjectBoardSnapshot>,
  kind: "add" | "remove",
  raw: z.input<typeof ticketDependencyInput>,
  runners?: {
    add?: (
      args: z.output<typeof ticketDependencyInput>,
    ) => ReturnType<typeof addPlanningTicketDependency>;
    remove?: (
      args: z.output<typeof ticketDependencyInput>,
    ) => ReturnType<typeof removePlanningTicketDependency>;
  },
) {
  const args = ticketDependencyInput.parse(raw);
  const sameEdge = (e: { ticketId: string; prerequisiteId: string }) =>
    e.ticketId === args.ticketId && e.prerequisiteId === args.prerequisiteId;
  if (kind === "add") {
    const edges = untrack(boardQuery.data)?.dependencies ?? [];
    if (edges.some(sameEdge)) throw new Error("This prerequisite is already linked");
    if (dependencyWouldCycle(edges, args.ticketId, args.prerequisiteId))
      throw new Error("Ticket dependencies cannot contain a cycle");
    const result = await (runners?.add ?? ((a) => addPlanningTicketDependency({ data: [a] })))(
      args,
    );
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
  const result = await (runners?.remove ?? ((a) => removePlanningTicketDependency({ data: [a] })))(
    args,
  );
  patchCell(boardQuery, (b) => ({
    ...bumpTicketVersion(b, args.ticketId, result.version),
    dependencies: b.dependencies.filter((e) => !sameEdge(e)),
  }));
  return result;
}

const patchKnowledge = (
  outlineQuery: QueryCell<PlanningKnowledgeOutlineSnapshot>,
  pageQuery: QueryCell<PlanningKnowledgePage | null>,
  pageId: string,
  fields: Partial<Pick<PlanningKnowledgePage, "parentId" | "icon" | "version">>,
) => {
  patchCell(outlineQuery, (cur) => ({
    pages: cur.pages.map((p) => (p.id === pageId ? { ...p, ...fields } : p)),
  }));
  const curPage = untrack(pageQuery.data);
  if (curPage?.id === pageId) pageQuery.mutate({ ...curPage, ...fields });
};

export async function optimisticMoveKnowledgePage(
  outlineQuery: QueryCell<PlanningKnowledgeOutlineSnapshot>,
  pageQuery: QueryCell<PlanningKnowledgePage | null>,
  raw: z.input<typeof moveKnowledgePageInput>,
  run = (args: z.output<typeof moveKnowledgePageInput>) =>
    movePlanningKnowledgePage({ data: [args] }),
) {
  const args = moveKnowledgePageInput.parse(raw);
  const prevOutline = untrack(outlineQuery.data);
  const prevPage = untrack(pageQuery.data);
  if (prevOutline) {
    const order = new Map(
      movePageOrder(prevOutline.pages, args.pageId, args.parentId, args.beforeId).map((id, i) => [
        id,
        i,
      ]),
    );
    outlineQuery.mutate({
      pages: prevOutline.pages.map((p) => {
        const sortOrder = order.get(p.id);
        return sortOrder !== undefined ? { ...p, parentId: args.parentId, sortOrder } : p;
      }),
    });
    const nextOrder = prevPage ? order.get(prevPage.id) : undefined;
    if (prevPage && nextOrder !== undefined)
      pageQuery.mutate({ ...prevPage, parentId: args.parentId, sortOrder: nextOrder });
  }
  try {
    const result = await run(args);
    patchKnowledge(outlineQuery, pageQuery, result.pageId, {
      parentId: result.parentId,
      version: result.version,
    });
    void outlineQuery.reload?.();
    return result;
  } catch (cause) {
    if (prevOutline) outlineQuery.mutate(prevOutline);
    if (prevPage !== undefined) pageQuery.mutate(prevPage);
    throw cause;
  }
}

export async function updateKnowledgePageIcon(
  outlineQuery: QueryCell<PlanningKnowledgeOutlineSnapshot>,
  pageQuery: QueryCell<PlanningKnowledgePage | null>,
  raw: z.input<typeof knowledgePageIconInput>,
) {
  const result = await setPlanningKnowledgePageIcon({ data: [knowledgePageIconInput.parse(raw)] });
  patchKnowledge(outlineQuery, pageQuery, result.pageId, {
    icon: result.icon,
    version: result.version,
  });
  return result;
}

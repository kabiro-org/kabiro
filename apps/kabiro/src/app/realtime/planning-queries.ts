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

type Cell<T> = Pick<AsyncRead<T>, "data" | "mutate" | "optimistic"> & {
  reload?: () => Promise<void>;
};
type Board = PlanningProjectBoardSnapshot;
type Outline = PlanningKnowledgeOutlineSnapshot;

export function seedBootstrapPlanningPreloads(
  preloads: PreloadStore,
  userId: string,
  projects?: PlanningProjectsSnapshot,
  board?: BootstrapInitialBoard,
  options?: { readonly onlyIfMissing?: boolean },
): void {
  const seed = (key: string, value: unknown) => {
    if (!options?.onlyIfMissing || !preloads.has(key)) preloads.seed(key, value, 10_000);
  };
  if (projects) seed(queryKeys.planningProjects(userId), projects);
  if (board) seed(queryKeys.planningBoard(userId, board.projectId), board.board);
}

const patchCell = <T>(cell: Cell<T>, update: (cur: T) => T) => {
  const cur = untrack(cell.data);
  if (cur !== undefined) cell.mutate(update(cur));
};

const runOptimistic = <T, R>(
  cell: Cell<T>,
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

const findTicket = (b: Board, id: string) =>
  b.activeTickets.find((t) => t.id === id) ?? b.historyTickets.find((t) => t.id === id);

const upsertBoardTicket = (b: Board, tk: PlanningTicket): Board => {
  const hist = tk.state === "done" || tk.state === "cancelled";
  const without = (list: readonly PlanningTicket[]) => list.filter((t) => t.id !== tk.id);
  const put = (list: readonly PlanningTicket[]) =>
    list.some((t) => t.id === tk.id) ? list.map((t) => (t.id === tk.id ? tk : t)) : [tk, ...list];
  return {
    ...b,
    activeTickets: hist ? without(b.activeTickets) : put(b.activeTickets),
    historyTickets: hist ? put(b.historyTickets) : without(b.historyTickets),
    prerequisiteTickets: b.prerequisiteTickets.map((t) => (t.id === tk.id ? tk : t)),
  };
};

const bumpVersion = (b: Board, ticketId: string, version: number): Board => {
  const now = Date.now();
  const bump = (list: readonly PlanningTicket[]) =>
    list.map((t) => (t.id === ticketId ? { ...t, version, updatedAt: now } : t));
  return {
    ...b,
    activeTickets: bump(b.activeTickets),
    historyTickets: bump(b.historyTickets),
    prerequisiteTickets: bump(b.prerequisiteTickets),
  };
};

const patchWiki = (
  outlineQuery: Cell<Outline>,
  pageQuery: Cell<PlanningKnowledgePage | null>,
  pageId: string,
  fields: Partial<PlanningKnowledgePage>,
) => {
  patchCell(outlineQuery, (cur) => ({
    pages: cur.pages.map((p) => (p.id === pageId ? { ...p, ...fields } : p)),
  }));
  const curPage = untrack(pageQuery.data);
  if (curPage?.id === pageId) pageQuery.mutate({ ...curPage, ...fields });
};

export const optimisticSetProjectBackground = (
  projectsQuery: Cell<PlanningProjectsSnapshot>,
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
  boardQuery: Cell<Board>,
  args: z.input<typeof moveTicketInput>,
  run = (input: z.input<typeof moveTicketInput>) => movePlanningTicket({ data: input }),
) =>
  runOptimistic(
    boardQuery,
    (before) => {
      const found = findTicket(before, args.ticketId);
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

const mutateTicket = async (boardQuery: Cell<Board>, run: () => Promise<PlanningTicket>) => {
  const tk = await run();
  patchCell(boardQuery, (b) => upsertBoardTicket(b, tk));
  return tk;
};

export const createBoardTicket = (
  boardQuery: Cell<Board>,
  args: z.input<typeof createTicketInput>,
) => mutateTicket(boardQuery, () => createPlanningTicket({ data: args }));

export const assignBoardTicketEpic = (
  boardQuery: Cell<Board>,
  args: z.input<typeof assignTicketEpicInput>,
) => mutateTicket(boardQuery, () => assignPlanningTicketEpic({ data: args }));

export async function saveBoardEpic(
  boardQuery: Cell<Board>,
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
  boardQuery: Cell<Board>,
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
  const same = (e: { ticketId: string; prerequisiteId: string }) =>
    e.ticketId === args.ticketId && e.prerequisiteId === args.prerequisiteId;
  if (kind === "add") {
    const edges = untrack(boardQuery.data)?.dependencies ?? [];
    if (edges.some(same)) throw new Error("This prerequisite is already linked");
    if (dependencyWouldCycle(edges, args.ticketId, args.prerequisiteId))
      throw new Error("Ticket dependencies cannot contain a cycle");
  }
  const result =
    kind === "add"
      ? await (runners?.add ?? ((a) => addPlanningTicketDependency({ data: a })))(args)
      : await (runners?.remove ?? ((a) => removePlanningTicketDependency({ data: a })))(args);
  patchCell(boardQuery, (b) => {
    const next = bumpVersion(b, args.ticketId, result.version);
    const filtered = next.dependencies.filter((e) => !same(e));
    if (kind === "remove" || !("dependency" in result)) return { ...next, dependencies: filtered };
    const known = findTicket(b, args.prerequisiteId);
    return {
      ...next,
      dependencies: [...filtered, result.dependency],
      prerequisiteTickets:
        known && !next.prerequisiteTickets.some((t) => t.id === args.prerequisiteId)
          ? [...next.prerequisiteTickets, known]
          : next.prerequisiteTickets,
    };
  });
  return result;
}

export const optimisticMoveKnowledgePage = (
  outlineQuery: Cell<Outline>,
  pageQuery: Cell<PlanningKnowledgePage | null>,
  args: z.input<typeof moveKnowledgePageInput>,
  run = (input: z.input<typeof moveKnowledgePageInput>) =>
    movePlanningKnowledgePage({ data: input }),
) =>
  action(async function* () {
    const [prevOutline, prevPage] = [untrack(outlineQuery.data), untrack(pageQuery.data)];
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
    const res = await run(args);
    yield;
    patchWiki(outlineQuery, pageQuery, res.pageId, {
      parentId: res.parentId,
      version: res.version,
    });
    void outlineQuery.reload?.();
    return res;
  })();

export async function updateKnowledgePageIcon(
  outlineQuery: Cell<Outline>,
  pageQuery: Cell<PlanningKnowledgePage | null>,
  args: z.input<typeof knowledgePageIconInput>,
) {
  const res = await setPlanningKnowledgePageIcon({ data: args });
  patchWiki(outlineQuery, pageQuery, res.pageId, { icon: res.icon, version: res.version });
  return res;
}

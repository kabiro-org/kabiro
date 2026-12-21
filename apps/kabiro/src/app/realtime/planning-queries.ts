import { action, untrack } from "solid-js";
import type { z } from "zod";
import type { moveTicketInput, projectBackgroundInput } from "#domain/ticket";
import type {
  PlanningProjectBoardSnapshot,
  PlanningProjectsSnapshot,
  PlanningTicket,
} from "../../planning/board/contracts";
import { movePlanningTicket, setProjectBackground } from "../../platform/server-functions/planning";
import type { AsyncRead } from "./reads";

type Cell<T> = Pick<AsyncRead<T>, "data" | "mutate" | "optimistic">;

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
    const latest = untrack(cell.data);
    if (latest !== undefined) cell.mutate(reconcile(latest, result));
    return result;
  })();

const moveInBoard = (b: PlanningProjectBoardSnapshot, tk: PlanningTicket) => {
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
  boardQuery: Cell<PlanningProjectBoardSnapshot>,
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
        ? moveInBoard(before, {
            ...found,
            state: args.state,
            version: args.expectedVersion + 1,
            updatedAt: Date.now(),
          })
        : undefined;
    },
    () => run(args),
    moveInBoard,
  );

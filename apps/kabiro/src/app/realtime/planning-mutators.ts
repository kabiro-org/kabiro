import { untrack } from "solid-js";
import type { z } from "zod";
import { movePageOrder } from "#domain/knowledge";
import { dependencyWouldCycle } from "#domain/ticket";
import {
  assignTicketEpicInput,
  createEpicInput,
  createTicketInput,
  knowledgePageIconInput,
  moveKnowledgePageInput,
  moveTicketInput,
  type PlanningEpic,
  type PlanningKnowledgeOutlineSnapshot,
  type PlanningKnowledgePage,
  type PlanningProject,
  type PlanningProjectBoardSnapshot,
  type PlanningProjectsSnapshot,
  type PlanningTicket,
  projectBackgroundInput,
  ticketDependencyInput,
  updateEpicInput,
} from "../../planning/board/contracts";
import type { PlanningTransport } from "./planning-state";
import { isUnauthorizedError } from "./reads";

export interface PlanningMutators {
  readonly projects: {
    readonly setBackground: PlanningTransport["setProjectBackground"];
  };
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

export interface PlanningMutationGate {
  begin(key: string): number;
  isLatest(key: string, token: number): boolean;
  shouldRefresh(key: string | undefined): boolean;
  requestRefresh(key: string): void;
  finish(key: string): void;
  clear(): void;
}

export function createMutationGate(onFlush: (key: string) => void): PlanningMutationGate {
  const active = new Map<string, number>();
  const latestSeq = new Map<string, number>();
  const pending = new Set<string>();
  let seq = 0;

  return {
    begin(key) {
      const token = ++seq;
      active.set(key, (active.get(key) ?? 0) + 1);
      latestSeq.set(key, token);
      return token;
    },
    isLatest(key, token) {
      return latestSeq.get(key) === token;
    },
    shouldRefresh(key) {
      if (!key) return true;
      const busy = key === "*" ? active.size > 0 : (active.get(key) ?? 0) > 0;
      if (!busy) return true;
      pending.add(key);
      return false;
    },
    requestRefresh(key) {
      pending.add(key);
    },
    finish(key) {
      const remaining = Math.max(0, (active.get(key) ?? 1) - 1);
      if (remaining === 0) active.delete(key);
      else active.set(key, remaining);
      if (remaining === 0 && pending.delete(key)) onFlush(key);
      if (active.size === 0 && pending.delete("*")) onFlush("*");
    },
    clear() {
      active.clear();
      latestSeq.clear();
      pending.clear();
    },
  };
}

interface SliceHandle<T> {
  readonly read: () => T | undefined;
  readonly mutate: (next: T) => void;
}

export interface PlanningMutatorDeps {
  readonly transport: () => PlanningTransport;
  readonly onUnauthorized: () => void;
  readonly projects: SliceHandle<PlanningProjectsSnapshot> & {
    readonly gate: PlanningMutationGate;
  };
  readonly board: SliceHandle<PlanningProjectBoardSnapshot> & {
    readonly activeProjectId: () => string | undefined;
    readonly gate: PlanningMutationGate;
  };
  readonly knowledge: {
    readonly outline: SliceHandle<PlanningKnowledgeOutlineSnapshot> & {
      readonly activeProjectId: () => string | undefined;
    };
    readonly page: SliceHandle<PlanningKnowledgePage | null> & {
      readonly activeProjectId: () => string | undefined;
    };
    readonly gate: PlanningMutationGate;
  };
}

function isHistoryState(state: PlanningTicket["state"]): boolean {
  return state === "done" || state === "cancelled";
}

function sortEpicsInPlace(epics: PlanningEpic[]) {
  epics.sort((a, b) => a.title.localeCompare(b.title));
}

function findTicketInBoard(
  board: PlanningProjectBoardSnapshot,
  ticketId: string,
): PlanningTicket | undefined {
  return (
    board.activeTickets.find((item) => item.id === ticketId) ??
    board.historyTickets.find((item) => item.id === ticketId)
  );
}

function upsertTicketInBoard(draft: PlanningProjectBoardSnapshot, ticket: PlanningTicket) {
  const inHistory = isHistoryState(ticket.state);
  const removeFrom = inHistory ? draft.activeTickets : draft.historyTickets;
  const target = inHistory ? draft.historyTickets : draft.activeTickets;
  const removeIndex = removeFrom.findIndex((item) => item.id === ticket.id);
  if (removeIndex >= 0) removeFrom.splice(removeIndex, 1);
  const targetIndex = target.findIndex((item) => item.id === ticket.id);
  if (targetIndex >= 0) target[targetIndex] = ticket;
  else target.unshift(ticket);
  const prereqIndex = draft.prerequisiteTickets.findIndex((item) => item.id === ticket.id);
  if (prereqIndex >= 0) draft.prerequisiteTickets[prereqIndex] = ticket;
}

function setTicketVersionInBoard(
  draft: PlanningProjectBoardSnapshot,
  ticketId: string,
  version: number,
) {
  const now = Date.now();
  for (const bucket of [draft.activeTickets, draft.historyTickets, draft.prerequisiteTickets]) {
    const row = bucket.find((item) => item.id === ticketId);
    if (row) {
      row.version = version;
      row.updatedAt = now;
    }
  }
}

export function createPlanningMutators(deps: PlanningMutatorDeps): PlanningMutators {
  const { transport, onUnauthorized, projects, board, knowledge } = deps;
  const pendingBackgroundBase = new Map<string, PlanningProject>();

  async function runDirect<TArgs, TResult>(
    schema: { parse(input: unknown): TArgs },
    rawInput: unknown,
    execute: (args: TArgs) => Promise<TResult>,
    apply: (args: TArgs, result: TResult) => void,
  ): Promise<TResult> {
    const args = schema.parse(rawInput);
    try {
      const result = await execute(args);
      apply(args, result);
      return result;
    } catch (cause) {
      if (isUnauthorizedError(cause)) onUnauthorized();
      throw cause;
    }
  }

  function patchActiveBoard(
    projectId: string,
    patch: (draft: PlanningProjectBoardSnapshot) => void,
  ) {
    if (untrack(board.activeProjectId) !== projectId) return;
    const current = untrack(board.read);
    if (!current) return;
    const next = structuredClone(current);
    patch(next);
    board.mutate(next);
  }

  function patchActiveKnowledge(
    projectId: string,
    patchOutline: (
      pages: PlanningKnowledgeOutlineSnapshot["pages"],
    ) => PlanningKnowledgeOutlineSnapshot["pages"],
    patchPage: (page: PlanningKnowledgePage) => PlanningKnowledgePage,
  ) {
    if (untrack(knowledge.outline.activeProjectId) === projectId) {
      const current = untrack(knowledge.outline.read);
      if (current) knowledge.outline.mutate({ pages: patchOutline(current.pages) });
    }
    if (untrack(knowledge.page.activeProjectId) === projectId) {
      const current = untrack(knowledge.page.read);
      if (current) knowledge.page.mutate(patchPage(current));
    }
  }

  function applyOptimisticKnowledgeMove(
    args: z.output<typeof moveKnowledgePageInput>,
    beforeOutline: PlanningKnowledgeOutlineSnapshot,
    beforePage: PlanningKnowledgePage | null | undefined,
  ) {
    const order = movePageOrder(beforeOutline.pages, args.pageId, args.parentId, args.beforeId);
    const orderIndex = new Map(order.map((id, idx) => [id, idx]));
    knowledge.outline.mutate({
      pages: beforeOutline.pages.map((row) => {
        const sortOrder = orderIndex.get(row.id);
        return sortOrder !== undefined ? { ...row, parentId: args.parentId, sortOrder } : row;
      }),
    });
    const nextOrder = beforePage ? orderIndex.get(beforePage.id) : undefined;
    if (beforePage && nextOrder !== undefined) {
      knowledge.page.mutate({ ...beforePage, parentId: args.parentId, sortOrder: nextOrder });
    }
  }

  function patchKnowledgePage(
    projectId: string,
    pageId: string,
    fields: Partial<Pick<PlanningKnowledgePage, "parentId" | "icon" | "version">>,
  ) {
    patchActiveKnowledge(
      projectId,
      (pages) => pages.map((row) => (row.id === pageId ? { ...row, ...fields } : row)),
      (page) => (page.id === pageId ? { ...page, ...fields } : page),
    );
  }

  function snapshotActiveKnowledge(projectId: string) {
    const outline =
      untrack(knowledge.outline.activeProjectId) === projectId
        ? untrack(knowledge.outline.read)
        : undefined;
    const page =
      untrack(knowledge.page.activeProjectId) === projectId
        ? untrack(knowledge.page.read)
        : undefined;
    return {
      outline,
      page,
      prevOutline: outline ? structuredClone(outline) : undefined,
      prevPage: page ? structuredClone(page) : undefined,
    };
  }

  function restoreKnowledgeSnapshot(
    projectId: string,
    prevOutline: PlanningKnowledgeOutlineSnapshot | undefined,
    prevPage: PlanningKnowledgePage | undefined,
  ) {
    if (prevOutline && untrack(knowledge.outline.activeProjectId) === projectId) {
      knowledge.outline.mutate(prevOutline);
    }
    if (prevPage && untrack(knowledge.page.activeProjectId) === projectId) {
      knowledge.page.mutate(prevPage);
    }
  }

  return {
    projects: {
      async setBackground(rawInput) {
        const args = projectBackgroundInput.parse(rawInput);
        const before = untrack(projects.read);
        const currentRow = before?.projects.find((item) => item.id === args.projectId);
        if (currentRow && !pendingBackgroundBase.has(args.projectId)) {
          pendingBackgroundBase.set(args.projectId, structuredClone(currentRow));
        }
        const token = projects.gate.begin(args.projectId);
        if (before) {
          projects.mutate({
            ...before,
            projects: before.projects.map((item) =>
              item.id === args.projectId
                ? { ...item, desktopBackgroundKey: args.desktopBackgroundKey }
                : item,
            ),
          });
        }
        try {
          const updated = await transport().setProjectBackground(args);
          if (projects.gate.isLatest(args.projectId, token)) {
            pendingBackgroundBase.delete(args.projectId);
            const current = untrack(projects.read);
            if (current) {
              projects.mutate({
                ...current,
                projects: current.projects.map((item) => (item.id === updated.id ? updated : item)),
              });
            }
          }
          return updated;
        } catch (cause) {
          if (isUnauthorizedError(cause)) {
            pendingBackgroundBase.clear();
            onUnauthorized();
          } else if (projects.gate.isLatest(args.projectId, token)) {
            const restored = pendingBackgroundBase.get(args.projectId);
            pendingBackgroundBase.delete(args.projectId);
            const current = untrack(projects.read);
            if (restored && current) {
              projects.mutate({
                ...current,
                projects: current.projects.map((item) =>
                  item.id === restored.id ? restored : item,
                ),
              });
            }
          }
          throw cause;
        } finally {
          projects.gate.finish(args.projectId);
        }
      },
    },

    tickets: {
      create: (rawInput) =>
        runDirect(
          createTicketInput,
          rawInput,
          (args) => transport().createTicket(args),
          (args, created) =>
            patchActiveBoard(args.projectId, (draft) => upsertTicketInBoard(draft, created)),
        ),

      async move(rawInput) {
        const args = moveTicketInput.parse(rawInput);
        const isActive = () => untrack(board.activeProjectId) === args.projectId;
        const before = isActive() ? untrack(board.read) : undefined;
        const snapshotBefore = before ? structuredClone(before) : undefined;
        const token = board.gate.begin(args.projectId);
        if (before) {
          const found = findTicketInBoard(before, args.ticketId);
          if (found) {
            const next = structuredClone(before);
            upsertTicketInBoard(next, {
              ...found,
              state: args.state,
              version: args.expectedVersion + 1,
              updatedAt: Date.now(),
            });
            board.mutate(next);
          }
        }
        try {
          const updated = await transport().moveTicket(args);
          patchActiveBoard(args.projectId, (draft) => upsertTicketInBoard(draft, updated));
          return updated;
        } catch (cause) {
          if (isUnauthorizedError(cause)) onUnauthorized();
          else if (snapshotBefore && isActive() && board.gate.isLatest(args.projectId, token)) {
            board.mutate(snapshotBefore);
          }
          throw cause;
        } finally {
          board.gate.finish(args.projectId);
        }
      },

      assignEpic: (rawInput) =>
        runDirect(
          assignTicketEpicInput,
          rawInput,
          (args) => transport().assignTicketEpic(args),
          (args, updated) =>
            patchActiveBoard(args.projectId, (draft) => upsertTicketInBoard(draft, updated)),
        ),
    },

    epics: {
      create: (rawInput) =>
        runDirect(
          createEpicInput,
          rawInput,
          (args) => transport().createEpic(args),
          (args, created) =>
            patchActiveBoard(args.projectId, (draft) => {
              const index = draft.epics.findIndex((item) => item.id === created.id);
              if (index >= 0) draft.epics[index] = created;
              else draft.epics.push(created);
              sortEpicsInPlace(draft.epics);
            }),
        ),

      update: (rawInput) =>
        runDirect(
          updateEpicInput,
          rawInput,
          (args) => transport().updateEpic(args),
          (args, updated) =>
            patchActiveBoard(args.projectId, (draft) => {
              const index = draft.epics.findIndex((item) => item.id === updated.id);
              if (index >= 0) draft.epics[index] = updated;
              sortEpicsInPlace(draft.epics);
            }),
        ),
    },

    dependencies: {
      add(rawInput) {
        return runDirect(
          ticketDependencyInput,
          rawInput,
          (args) => {
            if (untrack(board.activeProjectId) === args.projectId) {
              const edges = untrack(board.read)?.dependencies ?? [];
              if (
                edges.some(
                  (edge) =>
                    edge.ticketId === args.ticketId && edge.prerequisiteId === args.prerequisiteId,
                )
              ) {
                throw new Error("This prerequisite is already linked");
              }
              if (dependencyWouldCycle(edges, args.ticketId, args.prerequisiteId)) {
                throw new Error("Ticket dependencies cannot contain a cycle");
              }
            }
            return transport().addTicketDependency(args);
          },
          (args, result) =>
            patchActiveBoard(args.projectId, (draft) => {
              const index = draft.dependencies.findIndex(
                (edge) =>
                  edge.ticketId === result.dependency.ticketId &&
                  edge.prerequisiteId === result.dependency.prerequisiteId,
              );
              if (index >= 0) draft.dependencies[index] = result.dependency;
              else draft.dependencies.push(result.dependency);
              if (!draft.prerequisiteTickets.some((item) => item.id === args.prerequisiteId)) {
                const known = findTicketInBoard(draft, args.prerequisiteId);
                if (known) draft.prerequisiteTickets.push(structuredClone(known));
              }
              setTicketVersionInBoard(draft, args.ticketId, result.version);
            }),
        );
      },

      remove: (rawInput) =>
        runDirect(
          ticketDependencyInput,
          rawInput,
          (args) => transport().removeTicketDependency(args),
          (args, result) =>
            patchActiveBoard(args.projectId, (draft) => {
              const index = draft.dependencies.findIndex(
                (edge) =>
                  edge.ticketId === result.ticketId &&
                  edge.prerequisiteId === result.prerequisiteId,
              );
              if (index >= 0) draft.dependencies.splice(index, 1);
              setTicketVersionInBoard(draft, args.ticketId, result.version);
            }),
        ),
    },

    knowledge: {
      async move(rawInput) {
        const args = moveKnowledgePageInput.parse(rawInput);
        const snap = snapshotActiveKnowledge(args.projectId);
        const token = knowledge.gate.begin(args.projectId);
        if (snap.outline) applyOptimisticKnowledgeMove(args, snap.outline, snap.page);
        try {
          const result = await transport().moveKnowledgePage(args);
          patchKnowledgePage(args.projectId, result.pageId, {
            parentId: result.parentId,
            version: result.version,
          });
          knowledge.gate.requestRefresh(args.projectId);
          return result;
        } catch (cause) {
          if (isUnauthorizedError(cause)) onUnauthorized();
          else if (knowledge.gate.isLatest(args.projectId, token)) {
            restoreKnowledgeSnapshot(args.projectId, snap.prevOutline, snap.prevPage);
          }
          throw cause;
        } finally {
          knowledge.gate.finish(args.projectId);
        }
      },

      setIcon: (rawInput) =>
        runDirect(
          knowledgePageIconInput,
          rawInput,
          (args) => transport().setKnowledgePageIcon(args),
          (args, result) =>
            patchKnowledgePage(args.projectId, result.pageId, {
              icon: result.icon,
              version: result.version,
            }),
        ),
    },
  };
}

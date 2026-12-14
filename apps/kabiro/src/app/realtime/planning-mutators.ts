import { untrack } from "solid-js";
import { movePageOrder } from "#domain/knowledge";
import { dependencyWouldCycle } from "#domain/ticket";
import {
  assignTicketEpicInput,
  createEpicInput,
  createTicketInput,
  knowledgePageIconInput,
  moveKnowledgePageInput,
  moveTicketInput,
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
    isLatest: (key, token) => latestSeq.get(key) === token,
    shouldRefresh(key) {
      if (!key) return true;
      const busy = key === "*" ? active.size > 0 : (active.get(key) ?? 0) > 0;
      if (busy) pending.add(key);
      return !busy;
    },
    requestRefresh: (key) => {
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

const findTicketInBoard = (board: PlanningProjectBoardSnapshot, ticketId: string) =>
  board.activeTickets.find((item) => item.id === ticketId) ??
  board.historyTickets.find((item) => item.id === ticketId);

function upsertTicketInBoard(draft: PlanningProjectBoardSnapshot, ticket: PlanningTicket) {
  const inHistory = ticket.state === "done" || ticket.state === "cancelled";
  const [removeFrom, target] = inHistory
    ? [draft.activeTickets, draft.historyTickets]
    : [draft.historyTickets, draft.activeTickets];
  const removeIdx = removeFrom.findIndex((item) => item.id === ticket.id);
  if (removeIdx >= 0) removeFrom.splice(removeIdx, 1);
  const targetIdx = target.findIndex((item) => item.id === ticket.id);
  if (targetIdx >= 0) target[targetIdx] = ticket;
  else target.unshift(ticket);
  const prereqIdx = draft.prerequisiteTickets.findIndex((item) => item.id === ticket.id);
  if (prereqIdx >= 0) draft.prerequisiteTickets[prereqIdx] = ticket;
}

const shallowCopyBoard = (board: PlanningProjectBoardSnapshot): PlanningProjectBoardSnapshot => ({
  activeTickets: [...board.activeTickets],
  historyTickets: [...board.historyTickets],
  prerequisiteTickets: [...board.prerequisiteTickets],
  epics: [...board.epics],
  dependencies: [...board.dependencies],
});

function setTicketVersionInBoard(
  draft: PlanningProjectBoardSnapshot,
  ticketId: string,
  version: number,
) {
  const now = Date.now();
  for (const bucket of [draft.activeTickets, draft.historyTickets, draft.prerequisiteTickets]) {
    const idx = bucket.findIndex((item) => item.id === ticketId);
    const row = idx >= 0 ? bucket[idx] : undefined;
    if (row) bucket[idx] = { ...row, version, updatedAt: now };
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

  async function runGated<TArgs, TResult, TSnap>(options: {
    schema: { parse(input: unknown): TArgs };
    rawInput: unknown;
    gate: PlanningMutationGate;
    keyOf: (args: TArgs) => string;
    optimistic: (args: TArgs) => TSnap;
    execute: (args: TArgs) => Promise<TResult>;
    commit: (args: TArgs, result: TResult, isLatest: boolean) => void;
    rollback: (args: TArgs, snap: TSnap, isLatest: boolean) => void;
    onUnauth?: () => void;
  }): Promise<TResult> {
    const args = options.schema.parse(options.rawInput);
    const key = options.keyOf(args);
    const snap = options.optimistic(args);
    const token = options.gate.begin(key);
    try {
      const result = await options.execute(args);
      options.commit(args, result, options.gate.isLatest(key, token));
      return result;
    } catch (cause) {
      if (isUnauthorizedError(cause)) {
        options.onUnauth?.();
        onUnauthorized();
      } else {
        options.rollback(args, snap, options.gate.isLatest(key, token));
      }
      throw cause;
    } finally {
      options.gate.finish(key);
    }
  }

  const patchProjects = (replace: (row: PlanningProject) => PlanningProject) => {
    const current = untrack(projects.read);
    if (current) projects.mutate({ ...current, projects: current.projects.map(replace) });
  };

  function patchActiveBoard(
    projectId: string,
    patch: (draft: PlanningProjectBoardSnapshot) => void,
  ) {
    if (untrack(board.activeProjectId) !== projectId) return;
    const current = untrack(board.read);
    if (!current) return;
    const next = shallowCopyBoard(current);
    patch(next);
    board.mutate(next);
  }

  function patchKnowledgePage(
    projectId: string,
    pageId: string,
    fields: Partial<Pick<PlanningKnowledgePage, "parentId" | "icon" | "version">>,
  ) {
    if (untrack(knowledge.outline.activeProjectId) === projectId) {
      const cur = untrack(knowledge.outline.read);
      if (cur) {
        knowledge.outline.mutate({
          pages: cur.pages.map((row) => (row.id === pageId ? { ...row, ...fields } : row)),
        });
      }
    }
    if (untrack(knowledge.page.activeProjectId) === projectId) {
      const cur = untrack(knowledge.page.read);
      if (cur) knowledge.page.mutate(cur.id === pageId ? { ...cur, ...fields } : cur);
    }
  }

  return {
    projects: {
      setBackground: (rawInput) =>
        runGated({
          schema: projectBackgroundInput,
          rawInput,
          gate: projects.gate,
          keyOf: (args) => args.projectId,
          optimistic(args) {
            const row = untrack(projects.read)?.projects.find((item) => item.id === args.projectId);
            if (row && !pendingBackgroundBase.has(args.projectId)) {
              pendingBackgroundBase.set(args.projectId, { ...row });
            }
            patchProjects((item) =>
              item.id === args.projectId
                ? { ...item, desktopBackgroundKey: args.desktopBackgroundKey }
                : item,
            );
          },
          execute: (args) => transport().setProjectBackground(args),
          commit(args, updated, isLatest) {
            if (!isLatest) return;
            pendingBackgroundBase.delete(args.projectId);
            patchProjects((item) => (item.id === updated.id ? updated : item));
          },
          rollback(args, _snap, isLatest) {
            if (!isLatest) return;
            const restored = pendingBackgroundBase.get(args.projectId);
            pendingBackgroundBase.delete(args.projectId);
            if (restored) patchProjects((item) => (item.id === restored.id ? restored : item));
          },
          onUnauth: () => pendingBackgroundBase.clear(),
        }),
    },

    tickets: {
      create: (rawInput) =>
        runDirect(
          createTicketInput,
          rawInput,
          (args) => transport().createTicket(args),
          (args, created) =>
            patchActiveBoard(args.projectId, (d) => upsertTicketInBoard(d, created)),
        ),
      move: (rawInput) =>
        runGated({
          schema: moveTicketInput,
          rawInput,
          gate: board.gate,
          keyOf: (args) => args.projectId,
          optimistic(args) {
            const before =
              untrack(board.activeProjectId) === args.projectId ? untrack(board.read) : undefined;
            const found = before ? findTicketInBoard(before, args.ticketId) : undefined;
            if (before && found) {
              const next = shallowCopyBoard(before);
              upsertTicketInBoard(next, {
                ...found,
                state: args.state,
                version: args.expectedVersion + 1,
                updatedAt: Date.now(),
              });
              board.mutate(next);
            }
            return before;
          },
          execute: (args) => transport().moveTicket(args),
          commit: (args, updated) =>
            patchActiveBoard(args.projectId, (draft) => upsertTicketInBoard(draft, updated)),
          rollback(args, before, isLatest) {
            if (before && isLatest && untrack(board.activeProjectId) === args.projectId) {
              board.mutate(before);
            }
          },
        }),
      assignEpic: (rawInput) =>
        runDirect(
          assignTicketEpicInput,
          rawInput,
          (args) => transport().assignTicketEpic(args),
          (args, updated) =>
            patchActiveBoard(args.projectId, (d) => upsertTicketInBoard(d, updated)),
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
              const idx = draft.epics.findIndex((item) => item.id === created.id);
              if (idx >= 0) draft.epics[idx] = created;
              else draft.epics.push(created);
              draft.epics.sort((a, b) => a.title.localeCompare(b.title));
            }),
        ),
      update: (rawInput) =>
        runDirect(
          updateEpicInput,
          rawInput,
          (args) => transport().updateEpic(args),
          (args, updated) =>
            patchActiveBoard(args.projectId, (draft) => {
              const idx = draft.epics.findIndex((item) => item.id === updated.id);
              if (idx >= 0) draft.epics[idx] = updated;
              draft.epics.sort((a, b) => a.title.localeCompare(b.title));
            }),
        ),
    },

    dependencies: {
      add: (rawInput) =>
        runDirect(
          ticketDependencyInput,
          rawInput,
          (args) => {
            if (untrack(board.activeProjectId) === args.projectId) {
              const edges = untrack(board.read)?.dependencies ?? [];
              if (
                edges.some(
                  (e) => e.ticketId === args.ticketId && e.prerequisiteId === args.prerequisiteId,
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
              const idx = draft.dependencies.findIndex(
                (e) =>
                  e.ticketId === result.dependency.ticketId &&
                  e.prerequisiteId === result.dependency.prerequisiteId,
              );
              if (idx >= 0) draft.dependencies[idx] = result.dependency;
              else draft.dependencies.push(result.dependency);
              if (!draft.prerequisiteTickets.some((item) => item.id === args.prerequisiteId)) {
                const known = findTicketInBoard(draft, args.prerequisiteId);
                if (known) draft.prerequisiteTickets.push(known);
              }
              setTicketVersionInBoard(draft, args.ticketId, result.version);
            }),
        ),
      remove: (rawInput) =>
        runDirect(
          ticketDependencyInput,
          rawInput,
          (args) => transport().removeTicketDependency(args),
          (args, result) =>
            patchActiveBoard(args.projectId, (draft) => {
              const idx = draft.dependencies.findIndex(
                (e) => e.ticketId === result.ticketId && e.prerequisiteId === result.prerequisiteId,
              );
              if (idx >= 0) draft.dependencies.splice(idx, 1);
              setTicketVersionInBoard(draft, args.ticketId, result.version);
            }),
        ),
    },

    knowledge: {
      move: (rawInput) =>
        runGated({
          schema: moveKnowledgePageInput,
          rawInput,
          gate: knowledge.gate,
          keyOf: (args) => args.projectId,
          optimistic(args) {
            const outline =
              untrack(knowledge.outline.activeProjectId) === args.projectId
                ? untrack(knowledge.outline.read)
                : undefined;
            const page =
              untrack(knowledge.page.activeProjectId) === args.projectId
                ? untrack(knowledge.page.read)
                : undefined;
            if (outline) {
              const order = movePageOrder(outline.pages, args.pageId, args.parentId, args.beforeId);
              const idxMap = new Map(order.map((id, i) => [id, i]));
              knowledge.outline.mutate({
                pages: outline.pages.map((row) => {
                  const sortOrder = idxMap.get(row.id);
                  return sortOrder !== undefined
                    ? { ...row, parentId: args.parentId, sortOrder }
                    : row;
                }),
              });
              const nextOrder = page ? idxMap.get(page.id) : undefined;
              if (page && nextOrder !== undefined) {
                knowledge.page.mutate({ ...page, parentId: args.parentId, sortOrder: nextOrder });
              }
            }
            return { outline, page };
          },
          execute: (args) => transport().moveKnowledgePage(args),
          commit(args, result) {
            patchKnowledgePage(args.projectId, result.pageId, {
              parentId: result.parentId,
              version: result.version,
            });
            knowledge.gate.requestRefresh(args.projectId);
          },
          rollback(args, snap, isLatest) {
            if (!isLatest) return;
            if (snap.outline && untrack(knowledge.outline.activeProjectId) === args.projectId) {
              knowledge.outline.mutate(snap.outline);
            }
            if (snap.page && untrack(knowledge.page.activeProjectId) === args.projectId) {
              knowledge.page.mutate(snap.page);
            }
          },
        }),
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

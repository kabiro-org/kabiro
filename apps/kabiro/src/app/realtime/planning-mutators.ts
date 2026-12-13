import { type StoreSetter, snapshot, untrack } from "solid-js";
import { dependencyWouldCycle } from "#domain/ticket";
import {
  assignTicketEpicInput,
  createEpicInput,
  createTicketInput,
  moveTicketInput,
  type PlanningDependency,
  type PlanningEpic,
  type PlanningProjectBoardSnapshot,
  type PlanningProjectsSnapshot,
  type PlanningTicket,
  projectBackgroundInput,
  ticketDependencyInput,
  updateEpicInput,
} from "../../planning/board/contracts";
import {
  createPlanningKnowledgeMutators,
  type PlanningKnowledgeMutatorDeps,
} from "./planning-knowledge-mutators";
import {
  findTicketInBoard,
  type PendingBackgroundEntry,
  type PlanningMutators,
  type PlanningTransport,
  removeTicketFromList,
  runOptimisticMutation,
  sortEpicsInPlace,
  updateTicketInBoard,
  upsertTicketInBoard,
} from "./planning-types";

interface PlanningProjectMutatorDeps {
  readonly store: PlanningProjectsSnapshot;
  readonly setStore: StoreSetter<PlanningProjectsSnapshot>;
  readonly pendingBackgrounds: Map<string, PendingBackgroundEntry>;
  readonly nextBackgroundSeq: () => number;
}

interface PlanningBoardMutatorDeps {
  readonly store: PlanningProjectBoardSnapshot;
  readonly setStore: StoreSetter<PlanningProjectBoardSnapshot>;
  readonly activeProjectId: () => string | undefined;
  readonly beginMutation: (projectId: string) => void;
  readonly finishMutation: (projectId: string) => void;
  readonly persistSnapshot: (projectId: string) => void;
}

interface PlanningMutatorDeps {
  readonly userId: () => string;
  readonly transport: () => PlanningTransport;
  readonly onUnauthorized: () => void;
  readonly projects: PlanningProjectMutatorDeps;
  readonly board: PlanningBoardMutatorDeps;
  readonly knowledge: PlanningKnowledgeMutatorDeps;
}

export function createPlanningMutators(deps: PlanningMutatorDeps): PlanningMutators {
  const { userId, transport, onUnauthorized, projects, board } = deps;

  function patchTicketVersionInBoard(
    ticketId: string,
    expectedVersion: number,
    nextVersion: number,
  ) {
    board.setStore((draft) => {
      updateTicketInBoard(draft, ticketId, (row) => {
        if (row.version === expectedVersion) {
          row.version = nextVersion;
          row.updatedAt = Date.now();
        }
      });
    });
  }

  function runBoardMutation<
    TArgs extends { readonly projectId: string },
    TState,
    TResult,
  >(options: {
    readonly schema: { parse(input: unknown): TArgs };
    readonly input: unknown;
    readonly optimistic: (args: TArgs) => TState | undefined;
    readonly execute: (args: TArgs) => Promise<TResult>;
    readonly commit: (args: TArgs, result: TResult, state: TState | undefined) => void;
    readonly rollback: (args: TArgs, state: TState) => void;
  }): Promise<TResult> {
    return runOptimisticMutation({
      schema: options.schema,
      input: options.input,
      onUnauthorized,
      begin: (args) => board.beginMutation(args.projectId),
      finish: (args) => board.finishMutation(args.projectId),
      optimistic: (args) =>
        board.activeProjectId() === args.projectId ? options.optimistic(args) : undefined,
      execute: options.execute,
      commit: (args, result, state) => {
        if (board.activeProjectId() !== args.projectId) return;
        options.commit(args, result, state);
        board.persistSnapshot(args.projectId);
      },
      rollback: (args, state) => {
        if (state === undefined || board.activeProjectId() !== args.projectId) return;
        options.rollback(args, state);
      },
    });
  }

  return {
    projects: {
      setBackground(rawInput) {
        return runOptimisticMutation({
          schema: projectBackgroundInput,
          input: rawInput,
          onUnauthorized,
          optimistic(args) {
            const seq = projects.nextBackgroundSeq();
            const existingPending = projects.pendingBackgrounds.get(args.projectId);
            const currentRow = untrack(() =>
              projects.store.projects.find((item) => item.id === args.projectId),
            );
            const previousKey = existingPending?.previousKey ?? currentRow?.desktopBackgroundKey;
            projects.pendingBackgrounds.set(args.projectId, {
              seq,
              key: args.desktopBackgroundKey,
              previousKey,
            });
            projects.setStore((draft) => {
              const row = draft.projects.find((item) => item.id === args.projectId);
              if (row) row.desktopBackgroundKey = args.desktopBackgroundKey;
            });
            return { seq, previousKey };
          },
          execute: (args) => transport().setProjectBackground(args),
          commit(args, updated, { seq }) {
            if (projects.pendingBackgrounds.get(args.projectId)?.seq !== seq) return;
            projects.pendingBackgrounds.delete(args.projectId);
            projects.setStore((draft) => {
              const index = draft.projects.findIndex((item) => item.id === updated.id);
              if (index >= 0) draft.projects[index] = updated;
            });
          },
          rollback(args, { seq, previousKey }) {
            if (projects.pendingBackgrounds.get(args.projectId)?.seq !== seq) return;
            projects.pendingBackgrounds.delete(args.projectId);
            if (previousKey === undefined) return;
            projects.setStore((draft) => {
              const row = draft.projects.find((item) => item.id === args.projectId);
              if (row) row.desktopBackgroundKey = previousKey;
            });
          },
        });
      },
    },

    tickets: {
      create(rawInput) {
        return runBoardMutation({
          schema: createTicketInput,
          input: rawInput,
          optimistic(args) {
            if (untrack(() => board.store.activeTickets.some((item) => item.id === args.id))) {
              return undefined;
            }
            const now = Date.now();
            const optimistic: PlanningTicket = {
              id: args.id,
              projectId: args.projectId,
              title: args.title,
              description: args.description,
              state: args.state ?? "inbox",
              version: 1,
              createdBy: userId(),
              createdAt: now,
              updatedAt: now,
              epicId: null,
              trashedAt: null,
              trashStopPending: false,
              trashError: null,
              convertedToEpicId: null,
              responsibleUserId: null,
              approvedRequirementRevisionId: null,
              approvedTechnicalDesignRevisionId: null,
              requirementApprovedBy: null,
              requirementApprovedAt: null,
            };
            board.setStore((draft) => {
              draft.activeTickets.unshift(optimistic);
            });
            return true;
          },
          execute: (args) => transport().createTicket(args),
          commit(_args, created) {
            board.setStore((draft) => upsertTicketInBoard(draft, created));
          },
          rollback(args) {
            board.setStore((draft) => removeTicketFromList(draft.activeTickets, args.id));
          },
        });
      },

      move(rawInput) {
        return runBoardMutation({
          schema: moveTicketInput,
          input: rawInput,
          optimistic(args) {
            const found = untrack(() => findTicketInBoard(board.store, args.ticketId));
            if (!found) return undefined;
            const previousTicket: PlanningTicket = { ...snapshot(found) };
            const nextVersion = args.expectedVersion + 1;
            board.setStore((draft) =>
              upsertTicketInBoard(draft, {
                ...previousTicket,
                state: args.state,
                version: nextVersion,
                updatedAt: Date.now(),
              }),
            );
            return { previousTicket, nextVersion };
          },
          execute: (args) => transport().moveTicket(args),
          commit(_args, updated) {
            board.setStore((draft) => upsertTicketInBoard(draft, updated));
          },
          rollback(_args, { previousTicket, nextVersion }) {
            board.setStore((draft) => {
              const current = findTicketInBoard(draft, previousTicket.id);
              if (current && current.version === nextVersion) {
                upsertTicketInBoard(draft, previousTicket);
              }
            });
          },
        });
      },

      assignEpic(rawInput) {
        return runBoardMutation({
          schema: assignTicketEpicInput,
          input: rawInput,
          optimistic(args) {
            const found = untrack(() => findTicketInBoard(board.store, args.ticketId));
            if (!found) return undefined;
            const previous = {
              epicId: found.epicId,
              version: found.version,
              updatedAt: found.updatedAt,
            };
            const nextVersion = args.expectedVersion + 1;
            const now = Date.now();
            board.setStore((draft) => {
              updateTicketInBoard(draft, args.ticketId, (row) => {
                row.epicId = args.epicId;
                row.version = nextVersion;
                row.updatedAt = now;
              });
            });
            return { previous, nextVersion };
          },
          execute: (args) => transport().assignTicketEpic(args),
          commit(_args, updated) {
            board.setStore((draft) => {
              updateTicketInBoard(draft, updated.id, (_row, bucket, index) => {
                bucket[index] = updated;
              });
            });
          },
          rollback(args, { previous, nextVersion }) {
            board.setStore((draft) => {
              updateTicketInBoard(draft, args.ticketId, (row) => {
                if (row.version === nextVersion) {
                  row.epicId = previous.epicId;
                  row.version = previous.version;
                  row.updatedAt = previous.updatedAt;
                }
              });
            });
          },
        });
      },
    },

    epics: {
      create(rawInput) {
        return runBoardMutation({
          schema: createEpicInput,
          input: rawInput,
          optimistic(args) {
            if (untrack(() => board.store.epics.some((item) => item.id === args.id))) {
              return undefined;
            }
            const now = Date.now();
            const optimistic: PlanningEpic = {
              id: args.id,
              projectId: args.projectId,
              parentId: args.parentId,
              title: args.title,
              description: args.description,
              version: 1,
              createdBy: userId(),
              createdAt: now,
              updatedAt: now,
            };
            board.setStore((draft) => {
              draft.epics.push(optimistic);
              sortEpicsInPlace(draft.epics);
            });
            return true;
          },
          execute: (args) => transport().createEpic(args),
          commit(_args, created) {
            board.setStore((draft) => {
              const index = draft.epics.findIndex((item) => item.id === created.id);
              if (index >= 0) draft.epics[index] = created;
              else draft.epics.push(created);
              sortEpicsInPlace(draft.epics);
            });
          },
          rollback(args) {
            board.setStore((draft) => {
              const index = draft.epics.findIndex((item) => item.id === args.id);
              if (index >= 0) draft.epics.splice(index, 1);
            });
          },
        });
      },

      update(rawInput) {
        return runBoardMutation({
          schema: updateEpicInput,
          input: rawInput,
          optimistic(args) {
            const found = untrack(() => board.store.epics.find((item) => item.id === args.epicId));
            if (!found) return undefined;
            const previous: PlanningEpic = { ...snapshot(found) };
            const nextVersion = args.expectedVersion + 1;
            board.setStore((draft) => {
              const row = draft.epics.find((item) => item.id === args.epicId);
              if (!row) return;
              if (args.title !== undefined) row.title = args.title;
              if (args.description !== undefined) row.description = args.description;
              if (args.parentId !== undefined) row.parentId = args.parentId;
              row.version = nextVersion;
              row.updatedAt = Date.now();
              if (args.title !== undefined) sortEpicsInPlace(draft.epics);
            });
            return { previous, nextVersion };
          },
          execute: (args) => transport().updateEpic(args),
          commit(_args, updated) {
            board.setStore((draft) => {
              const index = draft.epics.findIndex((item) => item.id === updated.id);
              if (index >= 0) draft.epics[index] = updated;
              sortEpicsInPlace(draft.epics);
            });
          },
          rollback(_args, { previous, nextVersion }) {
            board.setStore((draft) => {
              const index = draft.epics.findIndex((item) => item.id === previous.id);
              if (index >= 0 && draft.epics[index]?.version === nextVersion) {
                draft.epics[index] = previous;
                sortEpicsInPlace(draft.epics);
              }
            });
          },
        });
      },
    },

    dependencies: {
      add(rawInput) {
        return runBoardMutation({
          schema: ticketDependencyInput,
          input: rawInput,
          optimistic(args) {
            const edges = untrack(() => snapshot(board.store.dependencies));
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
            const nextVersion = args.expectedVersion + 1;
            const optimisticEdge: PlanningDependency = {
              projectId: args.projectId,
              ticketId: args.ticketId,
              prerequisiteId: args.prerequisiteId,
              createdBy: userId(),
              createdAt: Date.now(),
            };
            board.setStore((draft) => {
              draft.dependencies.push(optimisticEdge);
              if (!draft.prerequisiteTickets.some((item) => item.id === args.prerequisiteId)) {
                const known = findTicketInBoard(draft, args.prerequisiteId);
                if (known) draft.prerequisiteTickets.push({ ...snapshot(known) });
              }
            });
            patchTicketVersionInBoard(args.ticketId, args.expectedVersion, nextVersion);
            return nextVersion;
          },
          execute: (args) => transport().addTicketDependency(args),
          commit(args, result) {
            board.setStore((draft) => {
              const index = draft.dependencies.findIndex(
                (edge) =>
                  edge.ticketId === result.dependency.ticketId &&
                  edge.prerequisiteId === result.dependency.prerequisiteId,
              );
              if (index >= 0) draft.dependencies[index] = result.dependency;
              else draft.dependencies.push(result.dependency);
            });
            patchTicketVersionInBoard(args.ticketId, args.expectedVersion + 1, result.version);
          },
          rollback(args, nextVersion) {
            board.setStore((draft) => {
              const index = draft.dependencies.findIndex(
                (edge) =>
                  edge.ticketId === args.ticketId && edge.prerequisiteId === args.prerequisiteId,
              );
              if (index >= 0) draft.dependencies.splice(index, 1);
            });
            patchTicketVersionInBoard(args.ticketId, nextVersion, args.expectedVersion);
          },
        });
      },

      remove(rawInput) {
        return runBoardMutation({
          schema: ticketDependencyInput,
          input: rawInput,
          optimistic(args) {
            const found = untrack(() =>
              board.store.dependencies.find(
                (edge) =>
                  edge.ticketId === args.ticketId && edge.prerequisiteId === args.prerequisiteId,
              ),
            );
            if (!found) return undefined;
            const removedEdge: PlanningDependency = { ...snapshot(found) };
            const nextVersion = args.expectedVersion + 1;
            board.setStore((draft) => {
              const index = draft.dependencies.findIndex(
                (edge) =>
                  edge.ticketId === args.ticketId && edge.prerequisiteId === args.prerequisiteId,
              );
              if (index >= 0) draft.dependencies.splice(index, 1);
            });
            patchTicketVersionInBoard(args.ticketId, args.expectedVersion, nextVersion);
            return { removedEdge, nextVersion };
          },
          execute: (args) => transport().removeTicketDependency(args),
          commit(args, result) {
            board.setStore((draft) => {
              const index = draft.dependencies.findIndex(
                (edge) =>
                  edge.ticketId === result.ticketId &&
                  edge.prerequisiteId === result.prerequisiteId,
              );
              if (index >= 0) draft.dependencies.splice(index, 1);
            });
            patchTicketVersionInBoard(args.ticketId, args.expectedVersion + 1, result.version);
          },
          rollback(args, { removedEdge, nextVersion }) {
            board.setStore((draft) => {
              const exists = draft.dependencies.some(
                (edge) =>
                  edge.ticketId === removedEdge.ticketId &&
                  edge.prerequisiteId === removedEdge.prerequisiteId,
              );
              if (!exists) draft.dependencies.push(removedEdge);
            });
            patchTicketVersionInBoard(args.ticketId, nextVersion, args.expectedVersion);
          },
        });
      },
    },

    knowledge: createPlanningKnowledgeMutators(deps.knowledge),
  };
}

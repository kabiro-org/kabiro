import { type StoreSetter, snapshot, untrack } from "solid-js";
import type { z } from "zod";
import { dependencyWouldCycle } from "#domain/ticket/dependency";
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
  applyMovedTicketToBoard,
  isHistoryState,
  isUnauthenticated,
  type PendingBackgroundEntry,
  type PlanningMutators,
  type PlanningTransport,
  rejectedHandle,
  removeTicketFromList,
  sortEpicsInPlace,
  upsertTicketInList,
} from "./planning-types";

interface PlanningProjectMutatorDeps {
  readonly store: PlanningProjectsSnapshot;
  readonly setStore: StoreSetter<PlanningProjectsSnapshot>;
  readonly pendingBackgrounds: Map<string, PendingBackgroundEntry>;
  readonly nextBackgroundSeq: () => number;
  readonly persistSnapshot: () => void;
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
      for (const bucket of [draft.activeTickets, draft.historyTickets, draft.prerequisiteTickets]) {
        const row = bucket.find((item) => item.id === ticketId);
        if (row && row.version === expectedVersion) {
          row.version = nextVersion;
          row.updatedAt = Date.now();
        }
      }
    });
  }

  return {
    projects: {
      setBackground(rawInput) {
        let args: z.output<typeof projectBackgroundInput>;
        try {
          args = projectBackgroundInput.parse(rawInput);
        } catch (cause) {
          return rejectedHandle(cause);
        }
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

        const server = (async () => {
          try {
            const updated = await transport().setProjectBackground(args);
            if (projects.pendingBackgrounds.get(args.projectId)?.seq === seq) {
              projects.pendingBackgrounds.delete(args.projectId);
              projects.setStore((draft) => {
                const index = draft.projects.findIndex((item) => item.id === updated.id);
                if (index >= 0) draft.projects[index] = updated;
              });
              projects.persistSnapshot();
            }
            return updated;
          } catch (cause) {
            if (isUnauthenticated(cause)) onUnauthorized();
            if (projects.pendingBackgrounds.get(args.projectId)?.seq === seq) {
              projects.pendingBackgrounds.delete(args.projectId);
              if (previousKey !== undefined) {
                projects.setStore((draft) => {
                  const row = draft.projects.find((item) => item.id === args.projectId);
                  if (row) row.desktopBackgroundKey = previousKey;
                });
              }
            }
            throw cause;
          }
        })();
        return { client: Promise.resolve(), server };
      },
    },

    tickets: {
      create(rawInput) {
        let args: z.output<typeof createTicketInput>;
        try {
          args = createTicketInput.parse(rawInput);
        } catch (cause) {
          return rejectedHandle(cause);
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
          requirementApprovalId: null,
          approvedRequirementRevisionId: null,
          approvedTechnicalDesignRevisionId: null,
          requirementApprovedBy: null,
          requirementApprovedAt: null,
          approvedMonitoringIncidentId: null,
          approvedMonitoringPolicyId: null,
        };
        let inserted = false;
        if (board.activeProjectId() === args.projectId) {
          const alreadyExists = untrack(() =>
            board.store.activeTickets.some((item) => item.id === args.id),
          );
          if (!alreadyExists) {
            inserted = true;
            board.setStore((draft) => {
              draft.activeTickets.unshift(optimistic);
            });
          }
        }
        board.beginMutation(args.projectId);
        const server = (async () => {
          try {
            const created = await transport().createTicket(args);
            if (board.activeProjectId() === args.projectId) {
              board.setStore((draft) => {
                if (isHistoryState(created.state)) {
                  removeTicketFromList(draft.activeTickets, created.id);
                  upsertTicketInList(draft.historyTickets, created);
                } else {
                  removeTicketFromList(draft.historyTickets, created.id);
                  upsertTicketInList(draft.activeTickets, created);
                }
              });
              board.persistSnapshot(args.projectId);
            }
            return created;
          } catch (cause) {
            if (isUnauthenticated(cause)) onUnauthorized();
            else if (inserted && board.activeProjectId() === args.projectId) {
              board.setStore((draft) => {
                removeTicketFromList(draft.activeTickets, args.id);
              });
            }
            throw cause;
          } finally {
            board.finishMutation(args.projectId);
          }
        })();
        return { client: Promise.resolve(), server };
      },

      move(rawInput) {
        let args: z.output<typeof moveTicketInput>;
        try {
          args = moveTicketInput.parse(rawInput);
        } catch (cause) {
          return rejectedHandle(cause);
        }
        const nextVersion = args.expectedVersion + 1;
        let previousTicket: PlanningTicket | undefined;
        let wasInHistory = false;
        if (board.activeProjectId() === args.projectId) {
          const activeMatch = untrack(() =>
            board.store.activeTickets.find((item) => item.id === args.ticketId),
          );
          const historyMatch = activeMatch
            ? undefined
            : untrack(() => board.store.historyTickets.find((item) => item.id === args.ticketId));
          const found = activeMatch ?? historyMatch;
          if (found) {
            wasInHistory = Boolean(historyMatch);
            previousTicket = { ...snapshot(found) };
            const moved: PlanningTicket = {
              ...previousTicket,
              state: args.state,
              version: nextVersion,
              updatedAt: Date.now(),
            };
            board.setStore((draft) => applyMovedTicketToBoard(draft, moved, wasInHistory));
          }
        }

        board.beginMutation(args.projectId);
        const server = (async () => {
          try {
            const updated = await transport().moveTicket(args);
            if (board.activeProjectId() === args.projectId) {
              board.setStore((draft) => {
                if (isHistoryState(updated.state)) {
                  removeTicketFromList(draft.activeTickets, updated.id);
                  upsertTicketInList(draft.historyTickets, updated);
                } else {
                  removeTicketFromList(draft.historyTickets, updated.id);
                  upsertTicketInList(draft.activeTickets, updated);
                }
                const prereqIndex = draft.prerequisiteTickets.findIndex(
                  (item) => item.id === updated.id,
                );
                if (prereqIndex >= 0) draft.prerequisiteTickets[prereqIndex] = updated;
              });
              board.persistSnapshot(args.projectId);
            }
            return updated;
          } catch (cause) {
            if (isUnauthenticated(cause)) onUnauthorized();
            else if (previousTicket && board.activeProjectId() === args.projectId) {
              const rollback = previousTicket;
              board.setStore((draft) => {
                const current =
                  draft.activeTickets.find((item) => item.id === rollback.id) ??
                  draft.historyTickets.find((item) => item.id === rollback.id);
                if (current && current.version === nextVersion) {
                  if (wasInHistory) {
                    removeTicketFromList(draft.activeTickets, rollback.id);
                    upsertTicketInList(draft.historyTickets, rollback);
                  } else {
                    removeTicketFromList(draft.historyTickets, rollback.id);
                    upsertTicketInList(draft.activeTickets, rollback);
                  }
                  const prereqIndex = draft.prerequisiteTickets.findIndex(
                    (item) => item.id === rollback.id,
                  );
                  if (prereqIndex >= 0) draft.prerequisiteTickets[prereqIndex] = rollback;
                }
              });
            }
            throw cause;
          } finally {
            board.finishMutation(args.projectId);
          }
        })();
        return { client: Promise.resolve(), server };
      },

      assignEpic(rawInput) {
        let args: z.output<typeof assignTicketEpicInput>;
        try {
          args = assignTicketEpicInput.parse(rawInput);
        } catch (cause) {
          return rejectedHandle(cause);
        }
        const nextVersion = args.expectedVersion + 1;
        let previous: { epicId: string | null; version: number; updatedAt: number } | undefined;
        if (board.activeProjectId() === args.projectId) {
          const found = untrack(
            () =>
              board.store.activeTickets.find((item) => item.id === args.ticketId) ??
              board.store.historyTickets.find((item) => item.id === args.ticketId),
          );
          if (found) {
            previous = {
              epicId: found.epicId,
              version: found.version,
              updatedAt: found.updatedAt,
            };
            const now = Date.now();
            board.setStore((draft) => {
              for (const bucket of [
                draft.activeTickets,
                draft.historyTickets,
                draft.prerequisiteTickets,
              ]) {
                const row = bucket.find((item) => item.id === args.ticketId);
                if (row) {
                  row.epicId = args.epicId;
                  row.version = nextVersion;
                  row.updatedAt = now;
                }
              }
            });
          }
        }
        board.beginMutation(args.projectId);
        const server = (async () => {
          try {
            const updated = await transport().assignTicketEpic(args);
            if (board.activeProjectId() === args.projectId) {
              board.setStore((draft) => {
                for (const bucket of [
                  draft.activeTickets,
                  draft.historyTickets,
                  draft.prerequisiteTickets,
                ]) {
                  const index = bucket.findIndex((item) => item.id === updated.id);
                  if (index >= 0) bucket[index] = updated;
                }
              });
              board.persistSnapshot(args.projectId);
            }
            return updated;
          } catch (cause) {
            if (isUnauthenticated(cause)) onUnauthorized();
            else if (previous && board.activeProjectId() === args.projectId) {
              const rollback = previous;
              board.setStore((draft) => {
                for (const bucket of [
                  draft.activeTickets,
                  draft.historyTickets,
                  draft.prerequisiteTickets,
                ]) {
                  const row = bucket.find((item) => item.id === args.ticketId);
                  if (row && row.version === nextVersion) {
                    row.epicId = rollback.epicId;
                    row.version = rollback.version;
                    row.updatedAt = rollback.updatedAt;
                  }
                }
              });
            }
            throw cause;
          } finally {
            board.finishMutation(args.projectId);
          }
        })();
        return { client: Promise.resolve(), server };
      },
    },

    epics: {
      create(rawInput) {
        let args: z.output<typeof createEpicInput>;
        try {
          args = createEpicInput.parse(rawInput);
        } catch (cause) {
          return rejectedHandle(cause);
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
        let inserted = false;
        if (board.activeProjectId() === args.projectId) {
          const exists = untrack(() => board.store.epics.some((item) => item.id === args.id));
          if (!exists) {
            inserted = true;
            board.setStore((draft) => {
              draft.epics.push(optimistic);
              sortEpicsInPlace(draft.epics);
            });
          }
        }
        board.beginMutation(args.projectId);
        const server = (async () => {
          try {
            const created = await transport().createEpic(args);
            if (board.activeProjectId() === args.projectId) {
              board.setStore((draft) => {
                const index = draft.epics.findIndex((item) => item.id === created.id);
                if (index >= 0) draft.epics[index] = created;
                else draft.epics.push(created);
                sortEpicsInPlace(draft.epics);
              });
              board.persistSnapshot(args.projectId);
            }
            return created;
          } catch (cause) {
            if (isUnauthenticated(cause)) onUnauthorized();
            else if (inserted && board.activeProjectId() === args.projectId) {
              board.setStore((draft) => {
                const index = draft.epics.findIndex((item) => item.id === args.id);
                if (index >= 0) draft.epics.splice(index, 1);
              });
            }
            throw cause;
          } finally {
            board.finishMutation(args.projectId);
          }
        })();
        return { client: Promise.resolve(), server };
      },

      update(rawInput) {
        let args: z.output<typeof updateEpicInput>;
        try {
          args = updateEpicInput.parse(rawInput);
        } catch (cause) {
          return rejectedHandle(cause);
        }
        const nextVersion = args.expectedVersion + 1;
        let previous: PlanningEpic | undefined;
        if (board.activeProjectId() === args.projectId) {
          const found = untrack(() => board.store.epics.find((item) => item.id === args.epicId));
          if (found) {
            previous = { ...snapshot(found) };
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
          }
        }
        board.beginMutation(args.projectId);
        const server = (async () => {
          try {
            const updated = await transport().updateEpic(args);
            if (board.activeProjectId() === args.projectId) {
              board.setStore((draft) => {
                const index = draft.epics.findIndex((item) => item.id === updated.id);
                if (index >= 0) draft.epics[index] = updated;
                sortEpicsInPlace(draft.epics);
              });
              board.persistSnapshot(args.projectId);
            }
            return updated;
          } catch (cause) {
            if (isUnauthenticated(cause)) onUnauthorized();
            else if (previous && board.activeProjectId() === args.projectId) {
              const rollback = previous;
              board.setStore((draft) => {
                const index = draft.epics.findIndex((item) => item.id === rollback.id);
                if (index >= 0 && draft.epics[index]?.version === nextVersion) {
                  draft.epics[index] = rollback;
                  sortEpicsInPlace(draft.epics);
                }
              });
            }
            throw cause;
          } finally {
            board.finishMutation(args.projectId);
          }
        })();
        return { client: Promise.resolve(), server };
      },
    },

    dependencies: {
      add(rawInput) {
        let args: z.output<typeof ticketDependencyInput>;
        try {
          args = ticketDependencyInput.parse(rawInput);
        } catch (cause) {
          return rejectedHandle(cause);
        }
        if (board.activeProjectId() === args.projectId) {
          const edges = untrack(() => snapshot(board.store.dependencies));
          if (
            edges.some(
              (edge) =>
                edge.ticketId === args.ticketId && edge.prerequisiteId === args.prerequisiteId,
            )
          ) {
            return rejectedHandle(new Error("This prerequisite is already linked"));
          }
          if (dependencyWouldCycle(edges, args.ticketId, args.prerequisiteId)) {
            return rejectedHandle(new Error("Ticket dependencies cannot contain a cycle"));
          }
        }
        const nextVersion = args.expectedVersion + 1;
        const optimisticEdge: PlanningDependency = {
          projectId: args.projectId,
          ticketId: args.ticketId,
          prerequisiteId: args.prerequisiteId,
          createdBy: userId(),
          createdAt: Date.now(),
        };
        let inserted = false;
        if (board.activeProjectId() === args.projectId) {
          inserted = true;
          board.setStore((draft) => {
            draft.dependencies.push(optimisticEdge);
            if (!draft.prerequisiteTickets.some((item) => item.id === args.prerequisiteId)) {
              const known =
                draft.activeTickets.find((item) => item.id === args.prerequisiteId) ??
                draft.historyTickets.find((item) => item.id === args.prerequisiteId);
              if (known) draft.prerequisiteTickets.push({ ...snapshot(known) });
            }
          });
          patchTicketVersionInBoard(args.ticketId, args.expectedVersion, nextVersion);
        }
        board.beginMutation(args.projectId);
        const server = (async () => {
          try {
            const result = await transport().addTicketDependency(args);
            if (board.activeProjectId() === args.projectId) {
              board.setStore((draft) => {
                const index = draft.dependencies.findIndex(
                  (edge) =>
                    edge.ticketId === result.dependency.ticketId &&
                    edge.prerequisiteId === result.dependency.prerequisiteId,
                );
                if (index >= 0) draft.dependencies[index] = result.dependency;
                else draft.dependencies.push(result.dependency);
              });
              patchTicketVersionInBoard(args.ticketId, nextVersion, result.version);
              board.persistSnapshot(args.projectId);
            }
            return result;
          } catch (cause) {
            if (isUnauthenticated(cause)) onUnauthorized();
            else if (inserted && board.activeProjectId() === args.projectId) {
              board.setStore((draft) => {
                const index = draft.dependencies.findIndex(
                  (edge) =>
                    edge.ticketId === args.ticketId && edge.prerequisiteId === args.prerequisiteId,
                );
                if (index >= 0) draft.dependencies.splice(index, 1);
              });
              patchTicketVersionInBoard(args.ticketId, nextVersion, args.expectedVersion);
            }
            throw cause;
          } finally {
            board.finishMutation(args.projectId);
          }
        })();
        return { client: Promise.resolve(), server };
      },

      remove(rawInput) {
        let args: z.output<typeof ticketDependencyInput>;
        try {
          args = ticketDependencyInput.parse(rawInput);
        } catch (cause) {
          return rejectedHandle(cause);
        }
        const nextVersion = args.expectedVersion + 1;
        let removedEdge: PlanningDependency | undefined;
        if (board.activeProjectId() === args.projectId) {
          const found = untrack(() =>
            board.store.dependencies.find(
              (edge) =>
                edge.ticketId === args.ticketId && edge.prerequisiteId === args.prerequisiteId,
            ),
          );
          if (found) {
            removedEdge = { ...snapshot(found) };
            board.setStore((draft) => {
              const index = draft.dependencies.findIndex(
                (edge) =>
                  edge.ticketId === args.ticketId && edge.prerequisiteId === args.prerequisiteId,
              );
              if (index >= 0) draft.dependencies.splice(index, 1);
            });
            patchTicketVersionInBoard(args.ticketId, args.expectedVersion, nextVersion);
          }
        }
        board.beginMutation(args.projectId);
        const server = (async () => {
          try {
            const result = await transport().removeTicketDependency(args);
            if (board.activeProjectId() === args.projectId) {
              board.setStore((draft) => {
                const index = draft.dependencies.findIndex(
                  (edge) =>
                    edge.ticketId === result.ticketId &&
                    edge.prerequisiteId === result.prerequisiteId,
                );
                if (index >= 0) draft.dependencies.splice(index, 1);
              });
              patchTicketVersionInBoard(args.ticketId, nextVersion, result.version);
              board.persistSnapshot(args.projectId);
            }
            return result;
          } catch (cause) {
            if (isUnauthenticated(cause)) onUnauthorized();
            else if (removedEdge && board.activeProjectId() === args.projectId) {
              const restore = removedEdge;
              board.setStore((draft) => {
                const exists = draft.dependencies.some(
                  (edge) =>
                    edge.ticketId === restore.ticketId &&
                    edge.prerequisiteId === restore.prerequisiteId,
                );
                if (!exists) draft.dependencies.push(restore);
              });
              patchTicketVersionInBoard(args.ticketId, nextVersion, args.expectedVersion);
            }
            throw cause;
          } finally {
            board.finishMutation(args.projectId);
          }
        })();
        return { client: Promise.resolve(), server };
      },
    },

    knowledge: createPlanningKnowledgeMutators(deps.knowledge),
  };
}

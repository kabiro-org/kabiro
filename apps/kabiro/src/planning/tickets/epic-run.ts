import { and, asc, eq, inArray, isNotNull, isNull, ne, sql } from "drizzle-orm";
import type { z } from "zod";
import type { createDatabase } from "#db/client";
import { upsertInboxItemsIn } from "#db/inbox";
import { notifyInvalidation, notifyUserInboxInvalidation } from "#db/invalidation";
import { epic as E, ticket as T, ticketDependency as TD } from "#db/schema";
import {
  computeEpicWaves,
  type EpicRunState,
  epicFamilyIds,
  type epicRunInput,
  type TicketState,
} from "#domain/ticket";
import { projectDevelopmentAuthorityIn } from "../../platform/access/authority";
import { reportFailure } from "../../platform/server/failure-log";
import { policyIn } from "../../platform/usage/policy";
import { CommandError } from "../../shared/command-error";
import { createKeyedQueue } from "../../shared/singleflight";
import { createTaskSupervisor } from "../../shared/supervisor";

type FamilyTicket = {
  id: string;
  title: string;
  state: TicketState;
  branchName: string | null;
  mergeSha: string | null;
  deliveredAt: Date | null;
  createdBy: string;
  responsibleUserId: string | null;
};

export function createEpicRunController(options: {
  database: ReturnType<typeof createDatabase>;
  implementTicket: (userID: string, ticketID: string) => Promise<unknown>;
}) {
  const { database, implementTicket } = options;
  const db = database.db;
  const projectQueue = createKeyedQueue();
  const { spawn, isClosed, close } = createTaskSupervisor();

  async function notifyUnblockedTicket(
    projectID: string,
    ticket: Pick<FamilyTicket, "id" | "title" | "responsibleUserId" | "createdBy">,
    needsClarification = false,
  ) {
    const recipient = ticket.responsibleUserId ?? ticket.createdBy;
    if (!recipient) return;
    await db.transaction(async (tx) => {
      await upsertInboxItemsIn(tx, {
        userIds: [recipient],
        itemKey: needsClarification
          ? `epic-run-needs-spec:${ticket.id}`
          : `wave-unblocked:${ticket.id}`,
        kind: "ticket",
        eventId: crypto.randomUUID(),
        projectId: projectID,
        ticketId: ticket.id,
        title: needsClarification
          ? "Epic Run paused on Ticket — add details to start"
          : "Prerequisites delivered — Ticket is ready to build",
        preview: ticket.title,
        target: "ticket",
        targetId: ticket.id,
        needsAction: needsClarification,
      });
      await notifyUserInboxInvalidation(tx, recipient);
    });
  }

  async function isEpicStillRunning(projectID: string, epicID: string): Promise<boolean> {
    const [row] = await db
      .select({ runState: E.runState })
      .from(E)
      .where(and(eq(E.id, epicID), eq(E.projectId, projectID)))
      .limit(1);
    return row?.runState === "running";
  }

  async function loadOrderedCandidates(
    projectID: string,
    nonCancelled: readonly FamilyTicket[],
    deps: readonly { ticketId: string; prerequisiteId: string }[],
  ): Promise<FamilyTicket[]> {
    const candidateIDs = new Set(
      nonCancelled.filter((t) => t.state !== "done" && !t.branchName).map((t) => t.id),
    );
    if (!candidateIDs.size) return [];
    const prereqIDs = [
      ...new Set(deps.filter((d) => candidateIDs.has(d.ticketId)).map((d) => d.prerequisiteId)),
    ];
    const prereqRows = prereqIDs.length
      ? await db
          .select({ id: T.id, state: T.state, mergeSha: T.mergeSha, deliveredAt: T.deliveredAt })
          .from(T)
          .where(and(eq(T.projectId, projectID), inArray(T.id, prereqIDs)))
      : [];
    const delivered = new Set(
      prereqRows.filter((p) => p.state === "done" && p.mergeSha && p.deliveredAt).map((p) => p.id),
    );
    const prereqsByTicket = new Map<string, string[]>();
    for (const edge of deps) {
      if (!candidateIDs.has(edge.ticketId)) continue;
      const list = prereqsByTicket.get(edge.ticketId) ?? [];
      list.push(edge.prerequisiteId);
      prereqsByTicket.set(edge.ticketId, list);
    }
    return computeEpicWaves(nonCancelled, deps)
      .flatMap((w) => w.tickets)
      .filter(
        (t) =>
          candidateIDs.has(t.id) &&
          (prereqsByTicket.get(t.id) ?? []).every((pid) => delivered.has(pid)),
      );
  }

  async function admitWaveCandidates(
    projectID: string,
    epicID: string,
    actorID: string,
    candidates: readonly FamilyTicket[],
    slots: number,
  ): Promise<string[]> {
    const started: string[] = [];
    for (const candidate of candidates) {
      if (isClosed() || started.length >= slots) break;
      // Re-verify persisted runState before every single admission so pause takes effect immediately.
      if (!(await isEpicStillRunning(projectID, epicID))) break;
      if (isClosed()) break;
      try {
        await implementTicket(actorID, candidate.id);
        started.push(candidate.id);
      } catch (cause) {
        if (
          cause instanceof CommandError &&
          cause.message.includes("Finish the current specification")
        ) {
          await notifyUnblockedTicket(projectID, candidate, true).catch(
            reportFailure("Epic Run spec notice"),
          );
        } else {
          reportFailure("Epic Run ticket admission", { ticketId: candidate.id })(cause);
        }
      }
    }
    return started;
  }

  type ProjectEpicSnapshot = {
    allEpics: Array<{
      id: string;
      parentId: string | null;
      runState: EpicRunState;
      runStartedBy: string | null;
      runUpdatedAt: Date | null;
    }>;
    deps: Array<{ ticketId: string; prerequisiteId: string }>;
    parallelBuilds: number;
    activeCount: number;
  };

  async function loadProjectEpicSnapshot(projectID: string): Promise<ProjectEpicSnapshot> {
    const [allEpics, pol, deps, [activeRow]] = await Promise.all([
      db
        .select({
          id: E.id,
          parentId: E.parentId,
          runState: E.runState,
          runStartedBy: E.runStartedBy,
          runUpdatedAt: E.runUpdatedAt,
        })
        .from(E)
        .where(eq(E.projectId, projectID)),
      policyIn(db, projectID).catch(() => null),
      db
        .select({ ticketId: TD.ticketId, prerequisiteId: TD.prerequisiteId })
        .from(TD)
        .where(eq(TD.projectId, projectID)),
      db
        .select({ count: sql<number>`count(*)::int` })
        .from(T)
        .where(
          and(
            eq(T.projectId, projectID),
            isNull(T.trashedAt),
            ne(T.state, "cancelled"),
            isNotNull(T.branchName),
            isNull(T.mergeSha),
            isNull(T.codingStoppedAt),
          ),
        ),
    ]);
    return {
      allEpics,
      deps,
      parallelBuilds: pol?.effective.parallelBuilds ?? 3,
      activeCount: Number(activeRow?.count ?? 0),
    };
  }

  async function advanceEpicRunLocked(
    projectID: string,
    epicID: string,
    initiatorUserID: string,
    shared?: ProjectEpicSnapshot,
  ): Promise<string[]> {
    const snapshot = shared ?? (await loadProjectEpicSnapshot(projectID));
    const target = snapshot.allEpics.find((e) => e.id === epicID);
    if (target?.runState !== "running") return [];
    const family = [...epicFamilyIds(snapshot.allEpics, epicID)];
    const familyTickets = await db
      .select({
        id: T.id,
        title: T.title,
        state: T.state,
        branchName: T.branchName,
        mergeSha: T.mergeSha,
        deliveredAt: T.deliveredAt,
        createdBy: T.createdBy,
        responsibleUserId: T.responsibleUserId,
      })
      .from(T)
      .where(and(eq(T.projectId, projectID), isNull(T.trashedAt), inArray(T.epicId, family)))
      .orderBy(asc(T.createdAt), asc(T.id));

    const nonCancelled = familyTickets.filter((t) => t.state !== "cancelled");
    // Empty, all-cancelled, or completely delivered Epics cleanly settle back to idle.
    if (nonCancelled.length === 0 || nonCancelled.every((t) => t.state === "done" && t.mergeSha)) {
      await db
        .update(E)
        .set({ runState: "idle", runUpdatedAt: new Date(), updatedAt: new Date() })
        .where(and(eq(E.id, epicID), eq(E.projectId, projectID), eq(E.runState, "running")));
      await notifyInvalidation(db, { projectId: projectID, scope: "planning" });
      return [];
    }

    const slots = Math.max(0, snapshot.parallelBuilds - snapshot.activeCount);
    if (slots <= 0) return [];
    const candidates = await loadOrderedCandidates(projectID, nonCancelled, snapshot.deps);
    const started = await admitWaveCandidates(
      projectID,
      epicID,
      target.runStartedBy ?? initiatorUserID,
      candidates,
      slots,
    );
    snapshot.activeCount += started.length;
    return started;
  }

  const advanceEpicRun = (projectID: string, epicID: string, initiatorUserID: string) =>
    isClosed()
      ? Promise.resolve([])
      : spawn(() =>
          projectQueue.run(projectID, () =>
            isClosed()
              ? Promise.resolve([])
              : advanceEpicRunLocked(projectID, epicID, initiatorUserID),
          ),
        );

  async function reconcileProjectRuns(projectID: string, fallbackUserID: string): Promise<void> {
    if (isClosed()) return;
    await spawn(() =>
      projectQueue.run(projectID, async () => {
        if (isClosed()) return;
        const snapshot = await loadProjectEpicSnapshot(projectID);
        const running = snapshot.allEpics
          .filter((e) => e.runState === "running")
          .sort(
            (a, b) =>
              (a.runUpdatedAt?.getTime() ?? 0) - (b.runUpdatedAt?.getTime() ?? 0) ||
              a.id.localeCompare(b.id),
          );
        for (const row of running) {
          if (isClosed()) return;
          await advanceEpicRunLocked(
            projectID,
            row.id,
            row.runStartedBy ?? fallbackUserID,
            snapshot,
          );
        }
      }),
    );
  }

  async function notifyNonRunningUnblocked(projectID: string, deliveredTicketID: string) {
    const dependents = await db
      .select({ ticketId: TD.ticketId })
      .from(TD)
      .where(and(eq(TD.projectId, projectID), eq(TD.prerequisiteId, deliveredTicketID)));
    if (!dependents.length) return;
    const depIDs = [...new Set(dependents.map((d) => d.ticketId))];
    const [tickets, allEpics, remainingEdges] = await Promise.all([
      db
        .select({
          id: T.id,
          title: T.title,
          epicId: T.epicId,
          createdBy: T.createdBy,
          responsibleUserId: T.responsibleUserId,
        })
        .from(T)
        .where(
          and(
            eq(T.projectId, projectID),
            isNull(T.trashedAt),
            inArray(T.id, depIDs),
            isNull(T.branchName),
            ne(T.state, "cancelled"),
            ne(T.state, "done"),
          ),
        ),
      db
        .select({ id: E.id, parentId: E.parentId, runState: E.runState })
        .from(E)
        .where(eq(E.projectId, projectID)),
      db
        .select({
          ticketId: TD.ticketId,
          prereqDone: sql<boolean>`(${T.state} = 'done' AND ${T.mergeSha} IS NOT NULL AND ${T.deliveredAt} IS NOT NULL)`,
        })
        .from(TD)
        .innerJoin(T, and(eq(T.id, TD.prerequisiteId), eq(T.projectId, TD.projectId)))
        .where(and(eq(TD.projectId, projectID), inArray(TD.ticketId, depIDs))),
    ]);
    const blocked = new Set(remainingEdges.filter((e) => !e.prereqDone).map((e) => e.ticketId));
    const epicById = new Map(allEpics.map((e) => [e.id, e]));
    const inRunningEpic = (epicId: string | null) => {
      const seen = new Set<string>();
      for (let cur = epicId ? epicById.get(epicId) : undefined; cur && !seen.has(cur.id); ) {
        if (cur.runState === "running") return true;
        seen.add(cur.id);
        cur = cur.parentId ? epicById.get(cur.parentId) : undefined;
      }
      return false;
    };
    for (const t of tickets) {
      if (blocked.has(t.id) || inRunningEpic(t.epicId)) continue;
      await notifyUnblockedTicket(projectID, t, false).catch(
        reportFailure("Unblocked ticket notice"),
      );
    }
  }

  return {
    close,
    async setEpicRun(
      userID: string,
      input: z.output<typeof epicRunInput>,
    ): Promise<{ epicId: string; runState: EpicRunState }> {
      if (isClosed()) throw new CommandError("unavailable", "Epic Runs are shutting down");
      const nextState: EpicRunState = input.action === "start" ? "running" : "paused";
      // Authorize and persist runState immediately (serialized on pause/start), then advance asynchronously.
      await db.transaction(async (tx) => {
        await projectDevelopmentAuthorityIn(tx, userID, input.projectId);
        const [updated] = await tx
          .update(E)
          .set({
            runState: nextState,
            ...(input.action === "start" ? { runStartedBy: userID } : {}),
            runUpdatedAt: new Date(),
            updatedAt: new Date(),
          })
          .where(and(eq(E.id, input.epicId), eq(E.projectId, input.projectId)))
          .returning({ id: E.id });
        if (!updated) throw new CommandError("not-found", "Epic not found");
        await notifyInvalidation(tx, { projectId: input.projectId, scope: "planning" });
      });
      if (nextState === "running") {
        void advanceEpicRun(input.projectId, input.epicId, userID).catch(
          reportFailure("Epic Run advance"),
        );
      }
      return { epicId: input.epicId, runState: nextState };
    },

    async onTicketDelivered(
      projectID: string,
      deliveredTicketID: string,
      userID: string,
    ): Promise<void> {
      if (isClosed()) return;
      // Always reconcile running Epics on delivery (refills capacity slots & completes leaf epics)
      // and notify owners of newly unblocked tickets outside running Epics.
      await spawn(() =>
        Promise.allSettled([
          reconcileProjectRuns(projectID, userID),
          notifyNonRunningUnblocked(projectID, deliveredTicketID),
        ]),
      );
    },

    async recover(): Promise<void> {
      if (isClosed()) return;
      const running = await db
        .select({
          id: E.id,
          projectId: E.projectId,
          runStartedBy: E.runStartedBy,
          createdBy: E.createdBy,
        })
        .from(E)
        .where(eq(E.runState, "running"))
        .orderBy(asc(E.runUpdatedAt), asc(E.id));
      for (const row of running) {
        void advanceEpicRun(row.projectId, row.id, row.runStartedBy ?? row.createdBy).catch(
          reportFailure("Epic Run startup recovery"),
        );
      }
    },
  };
}

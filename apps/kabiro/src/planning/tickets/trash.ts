import { and, eq, isNotNull, isNull, sql } from "drizzle-orm";
import type { createDatabase, DbExecutor } from "#db/client";
import { notifyTicketInboxSubscribersIn } from "#db/inbox";
import {
  changeInvalidationEvents,
  notifyInvalidation,
  ticketInvalidationEvents,
} from "#db/invalidation";
import { ticket, verification as verificationRecord, workspace } from "#db/schema";
import { activeRuns } from "../../agents/active-runs";
import { projectAuthorityIn } from "../../platform/access/authority";
import { reportFailure } from "../../platform/server/failure-log";
import { CommandError } from "../../shared/command-error";
import { runBounded } from "../../shared/run-bounded";
import { notifyTicketIn } from "./service";

export function createTicketTrashController(
  database: ReturnType<typeof createDatabase>,
  runtime: {
    retireTicketWorkspace(id: string): Promise<void>;
  },
  agent: { stop(id: string): Promise<unknown> },
  verification: { stopForTrash(id: string): Promise<void> },
) {
  const running = new Set<string>();
  let closed = false;
  const ticketWorkspaces = (ticketID: string, executor: DbExecutor = database.db) =>
    executor
      .select({ id: workspace.id, actorUID: workspace.actorUid })
      .from(workspace)
      .where(and(eq(workspace.ticketId, ticketID), eq(workspace.kind, "ticket")));

  async function reconcile(
    ticketID: string,
    onRetireTicketWorkspace?: (ticketID: string) => Promise<void>,
  ) {
    if (closed || running.has(ticketID)) return;
    running.add(ticketID);
    try {
      const planningRun = activeRuns.byTicket(ticketID);
      if (planningRun && planningRun.changeId === null)
        planningRun.abort.abort("Ticket moved to Trash.");
      await agent.stop(ticketID);
      const retireTicket = () =>
        onRetireTicketWorkspace
          ? onRetireTicketWorkspace(ticketID)
          : ticketWorkspaces(ticketID).then((rows) =>
              runBounded(rows, 6, async (w) => {
                await runtime.retireTicketWorkspace(w.id);
              }),
            );
      const results = await Promise.allSettled([
        verification.stopForTrash(ticketID),
        retireTicket(),
      ]);
      const rejected = results.find((r): r is PromiseRejectedResult => r.status === "rejected");
      if (rejected) throw rejected.reason;
      if (closed) return;
      const [row] = await database.db
        .select({ projectId: ticket.projectId })
        .from(ticket)
        .where(and(eq(ticket.id, ticketID), isNotNull(ticket.trashedAt)));
      if (row) await notifyTicketIn(database.db, row.projectId, ticketID);
    } catch (cause) {
      reportFailure("Trashed Ticket resource retirement")(cause);
    } finally {
      running.delete(ticketID);
    }
  }

  return {
    async trash(
      ticketID: string,
      userID: string,
      onRetireTicketWorkspace?: (ticketID: string) => Promise<void>,
    ) {
      await database.db.transaction(async (tx) => {
        const [saved] = await tx
          .update(ticket)
          .set({
            trashedAt: sql<Date>`COALESCE(${ticket.trashedAt},now())`,
            updatedAt: sql<Date>`now()`,
          })
          .where(eq(ticket.id, ticketID))
          .returning({
            projectID: ticket.projectId,
            deliveryApproval: ticket.deliveryApproval,
            mergeSha: ticket.mergeSha,
          });
        if (!saved) throw new CommandError("not-found", "Ticket not found");
        await projectAuthorityIn(tx, userID, saved.projectID);
        if (saved.deliveryApproval && !saved.mergeSha)
          throw new CommandError(
            "conflict",
            "Wait for the approved Delivery to finish before moving this Ticket to Trash",
          );
        const cancelled = await tx
          .update(verificationRecord)
          .set({
            cancelledAt: sql<Date>`COALESCE(${verificationRecord.cancelledAt},now())`,
            completedAt: sql<Date>`COALESCE(${verificationRecord.completedAt},now())`,
            updatedAt: sql<Date>`now()`,
          })
          .where(
            and(eq(verificationRecord.ticketId, ticketID), isNull(verificationRecord.completedAt)),
          )
          .returning({ id: verificationRecord.id });
        await notifyInvalidation(tx, [
          ...ticketInvalidationEvents({
            projectId: saved.projectID,
            ticketId: ticketID,
            planning: true,
            conversation: true,
          }),
          ...(cancelled.length
            ? changeInvalidationEvents({
                projectId: saved.projectID,
                changeId: ticketID,
                ticketId: ticketID,
              })
            : []),
        ]);
        await notifyTicketInboxSubscribersIn(tx, ticketID);
      });
      void reconcile(ticketID, onRetireTicketWorkspace);
    },
    restore: async (ticketID: string, userID: string) => {
      const [observed] = await database.db
        .select({
          projectID: ticket.projectId,
          trashedAt: ticket.trashedAt,
          trashedAtToken: sql<string>`${ticket.trashedAt}::text`,
        })
        .from(ticket)
        .where(eq(ticket.id, ticketID));
      if (!observed) throw new CommandError("not-found", "Ticket not found");
      await projectAuthorityIn(database.db, userID, observed.projectID);
      if (!observed.trashedAt) return;
      const observedTrashedAt = observed.trashedAtToken;
      if (
        running.has(ticketID) ||
        (await ticketWorkspaces(ticketID)).some((row) => row.actorUID !== null)
      )
        throw new CommandError("conflict", "Wait for Workspace retirement before restoring");
      return database.db.transaction(async (tx) => {
        const [saved] = await tx
          .select({ projectID: ticket.projectId, trashedAt: ticket.trashedAt })
          .from(ticket)
          .where(eq(ticket.id, ticketID));
        if (!saved) throw new CommandError("not-found", "Ticket not found");
        await projectAuthorityIn(tx, userID, saved.projectID);
        if (!saved.trashedAt) return;
        const [restored] = await tx
          .update(ticket)
          .set({ trashedAt: null, updatedAt: sql<Date>`now()` })
          .where(
            and(eq(ticket.id, ticketID), sql`${ticket.trashedAt}::text = ${observedTrashedAt}`),
          )
          .returning({ id: ticket.id });
        if (!restored) return;
        await notifyTicketIn(tx, saved.projectID, ticketID);
        await notifyTicketInboxSubscribersIn(tx, ticketID);
      });
    },
    async recover() {
      const tickets = await database.db
        .selectDistinct({ id: ticket.id })
        .from(ticket)
        .innerJoin(workspace, and(eq(workspace.ticketId, ticket.id), eq(workspace.kind, "ticket")))
        .where(isNotNull(ticket.trashedAt));
      for (const row of tickets) void reconcile(row.id);
    },
    close() {
      closed = true;
    },
  };
}

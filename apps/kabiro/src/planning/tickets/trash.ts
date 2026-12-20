import { and, eq, inArray, isNotNull, ne, sql } from "drizzle-orm";
import type { createDatabase, DbExecutor } from "#db/client";
import {
  changeInvalidationEvents,
  notifyInvalidation,
  ticketInvalidationEvents,
} from "#db/invalidation";
import { ticket, verification as verificationRecord, workspace } from "#db/schema";
import { activeRuns } from "../../agents/active-runs";
import { projectAuthorityIn } from "../../platform/access/authority";
import { CommandError } from "../../shared/command-error";

async function settleAll(tasks: Array<Promise<unknown>>): Promise<void> {
  const failed = (await Promise.allSettled(tasks)).find((item) => item.status === "rejected");
  if (failed) throw failed.reason;
}

const notifyTicketIn = (target: DbExecutor, projectId: string, ticketId: string) =>
  notifyInvalidation(
    target,
    ticketInvalidationEvents({ projectId, ticketId, planning: true, conversation: true }),
  );

export function createTicketTrashController(
  database: ReturnType<typeof createDatabase>,
  runtime: { stop(id: string): Promise<unknown> },
  agent: { stop(id: string): Promise<unknown> },
  verification: { stopForTrash(id: string): Promise<void> },
) {
  const running = new Set<string>();
  let closed = false;

  const unstoppedWorkspaces = (ticketID: string, executor: DbExecutor = database.db) =>
    executor
      .select({ id: workspace.id })
      .from(workspace)
      .where(
        and(
          eq(workspace.ticketId, ticketID),
          eq(workspace.kind, "ticket"),
          ne(workspace.state, "stopped"),
        ),
      );

  async function reconcile(ticketID: string) {
    if (closed || running.has(ticketID)) return;
    running.add(ticketID);
    try {
      const planningRun = activeRuns.byTicket(ticketID);
      if (planningRun && planningRun.changeId === null)
        planningRun.abort.abort("Ticket moved to Trash.");
      await settleAll([agent.stop(ticketID)]);
      await settleAll([verification.stopForTrash(ticketID)]);
      await settleAll((await unstoppedWorkspaces(ticketID)).map((w) => runtime.stop(w.id)));
      if (closed) return;
      const [row] = await database.db
        .select({ projectId: ticket.projectId })
        .from(ticket)
        .where(and(eq(ticket.id, ticketID), isNotNull(ticket.trashedAt)));
      if (row) await notifyTicketIn(database.db, row.projectId, ticketID);
    } catch {
      /* Unstopped workspaces remain observable in kabiro.workspace and retry on recovery. */
    } finally {
      running.delete(ticketID);
    }
  }

  return {
    async trash(ticketID: string, userID: string) {
      await database.db.transaction(async (tx) => {
        const [saved] = await tx
          .update(ticket)
          .set({
            trashedAt: sql<Date>`COALESCE(${ticket.trashedAt},now())`,
            version: sql<number>`CASE WHEN ${ticket.trashedAt} IS NULL THEN ${ticket.version}+1 ELSE ${ticket.version} END`,
            updatedAt: sql<Date>`now()`,
          })
          .where(eq(ticket.id, ticketID))
          .returning({ projectID: ticket.projectId, deliveryState: ticket.deliveryState });
        if (!saved) throw new CommandError("not-found", "Ticket not found");
        await projectAuthorityIn(tx, userID, saved.projectID);
        if (saved.deliveryState === "delivering")
          throw new CommandError(
            "conflict",
            "Wait for the approved Delivery to finish before moving this Ticket to Trash",
          );
        const cancelledVerifications = await tx
          .update(verificationRecord)
          .set({
            state: "cancelled",
            completedAt: sql<Date>`COALESCE(${verificationRecord.completedAt},now())`,
            updatedAt: sql<Date>`now()`,
          })
          .where(
            and(
              eq(verificationRecord.ticketId, ticketID),
              inArray(verificationRecord.state, ["pending", "runner-starting", "running"]),
            ),
          )
          .returning({ id: verificationRecord.id });
        await notifyInvalidation(tx, [
          ...ticketInvalidationEvents({
            projectId: saved.projectID,
            ticketId: ticketID,
            planning: true,
            conversation: true,
          }),
          ...(cancelledVerifications.length
            ? changeInvalidationEvents({
                projectId: saved.projectID,
                changeId: ticketID,
                ticketId: ticketID,
              })
            : []),
        ]);
      });
      void reconcile(ticketID);
    },
    restore: (ticketID: string, userID: string, expectedVersion: number) =>
      database.db.transaction(async (tx) => {
        const [saved] = await tx
          .select({ projectID: ticket.projectId, version: ticket.version })
          .from(ticket)
          .where(eq(ticket.id, ticketID));
        if (!saved) throw new CommandError("not-found", "Ticket not found");
        await projectAuthorityIn(tx, userID, saved.projectID);
        if (saved.version !== expectedVersion)
          throw new CommandError("conflict", "Ticket changed. Refresh Trash before restoring.");
        if ((await unstoppedWorkspaces(ticketID, tx)).length)
          throw new CommandError(
            "conflict",
            "Wait for Workspace stop confirmation before restoring",
          );
        const [restored] = await tx
          .update(ticket)
          .set({
            trashedAt: null,
            version: sql<number>`${ticket.version}+1`,
            updatedAt: sql<Date>`now()`,
          })
          .where(
            and(
              eq(ticket.id, ticketID),
              eq(ticket.version, expectedVersion),
              isNotNull(ticket.trashedAt),
            ),
          )
          .returning({ id: ticket.id });
        if (!restored) {
          const [again] = await tx
            .select({ trashedAt: ticket.trashedAt })
            .from(ticket)
            .where(eq(ticket.id, ticketID));
          if (again?.trashedAt)
            throw new CommandError("conflict", "Ticket changed. Refresh Trash before restoring.");
        }
        await notifyTicketIn(tx, saved.projectID, ticketID);
      }),
    async recover() {
      const tickets = await database.db
        .selectDistinct({ id: ticket.id })
        .from(ticket)
        .innerJoin(workspace, and(eq(workspace.ticketId, ticket.id), eq(workspace.kind, "ticket")))
        .where(and(isNotNull(ticket.trashedAt), ne(workspace.state, "stopped")));
      for (const row of tickets) void reconcile(row.id);
    },
    close() {
      closed = true;
    },
  };
}

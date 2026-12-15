import { and, eq, inArray, isNotNull, isNull, ne, or, sql } from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";
import { type createDatabase, type DatabaseTransaction, drizzleTransaction } from "#db/client";
import {
  agentTurnInvalidationEvents,
  changeInvalidationEvents,
  notifyInvalidation,
  ticketInvalidationEvents,
} from "#db/invalidation";
import {
  agentTurn,
  change,
  developmentWorkspace,
  runtimeAttempt,
  ticket,
  verification as verificationRecord,
} from "#db/schema";
import { projectAuthorityIn } from "../../platform/access/authority";
import { CommandError } from "../../shared/command-error";
import { stopChangeWork } from "./cancellation";

type TrashRuntime = { stop(id: string): Promise<unknown> };
type TrashAgent = { stop(id: string): Promise<unknown> };
type TrashVerification = { stopForTrash(id: string): Promise<void> };

const STOP_UNCONFIRMED = "Workspace stop is not confirmed. Retry stopping before restoring.";

export function createTicketTrashController(
  database: ReturnType<typeof createDatabase>,
  runtime: TrashRuntime,
  agent: TrashAgent,
  verification: TrashVerification,
) {
  const running = new Set<string>();
  let closed = false;

  const notifyTicket = (
    target: ReturnType<typeof createDatabase>["db"] | DatabaseTransaction,
    projectId: string,
    ticketId: string,
  ) =>
    notifyInvalidation(
      target,
      ticketInvalidationEvents({ projectId, ticketId, planning: true, conversation: true }),
    );

  const unstoppedAttempts = (ticketID: string) =>
    database.db
      .select({ id: runtimeAttempt.id })
      .from(runtimeAttempt)
      .leftJoin(developmentWorkspace, eq(developmentWorkspace.id, runtimeAttempt.workspaceId))
      .leftJoin(verificationRecord, eq(verificationRecord.id, runtimeAttempt.verificationId))
      .innerJoin(
        change,
        eq(
          change.id,
          sql<string>`COALESCE(${runtimeAttempt.changeId},${verificationRecord.changeId})`,
        ),
      )
      .where(
        and(
          eq(change.ticketId, ticketID),
          or(
            eq(developmentWorkspace.kind, "ticket"),
            eq(runtimeAttempt.isolatedKind, "verification"),
          ),
          ne(runtimeAttempt.state, "stopped"),
        ),
      );

  async function stopTicketWork(ticketID: string) {
    // Outside the Ticket transaction: Turn settlement locks Turn before Ticket.
    const stoppedTurns = await database.db
      .update(agentTurn)
      .set({
        state: "stopped",
        ownerToken: null,
        ownerExpiresAt: null,
        outcomeSummary: "Ticket moved to Trash.",
        updatedAt: sql<Date>`now()`,
      })
      .where(
        and(
          eq(agentTurn.ticketId, ticketID),
          isNull(agentTurn.changeId),
          inArray(agentTurn.state, ["pending", "dispatching", "running"]),
        ),
      )
      .returning();
    if (stoppedTurns.length > 0)
      await notifyInvalidation(
        database.db,
        stoppedTurns.flatMap((row) => agentTurnInvalidationEvents(row)),
      );
    const changes = await database.db
      .select({ id: change.id })
      .from(change)
      .where(eq(change.ticketId, ticketID));
    await stopChangeWork(changes.map((item) => agent.stop(item.id)));
    await stopChangeWork(changes.map((item) => verification.stopForTrash(item.id)));
    await stopChangeWork((await unstoppedAttempts(ticketID)).map((item) => runtime.stop(item.id)));
  }

  async function reconcile(ticketID: string) {
    if (closed || running.has(ticketID)) return;
    running.add(ticketID);
    try {
      await stopTicketWork(ticketID);
      if (closed) return;
      const [work] = await unstoppedAttempts(ticketID).limit(1);
      if (work) throw new Error(STOP_UNCONFIRMED);
      const [cleared] = await database.db
        .update(ticket)
        .set({ trashStopPending: false, trashError: null })
        .where(and(eq(ticket.id, ticketID), isNotNull(ticket.trashedAt)))
        .returning({ projectId: ticket.projectId });
      if (cleared) await notifyTicket(database.db, cleared.projectId, ticketID);
    } catch {
      if (!closed) {
        const [errored] = await database.db
          .update(ticket)
          .set({ trashError: STOP_UNCONFIRMED })
          .where(and(eq(ticket.id, ticketID), isNotNull(ticket.trashedAt)))
          .returning({ projectId: ticket.projectId });
        if (errored) await notifyTicket(database.db, errored.projectId, ticketID);
      }
    } finally {
      running.delete(ticketID);
    }
  }

  return {
    async trash(ticketID: string, userID: string) {
      await database.client.begin(async (transaction) => {
        const db = drizzleTransaction(transaction);
        const lockedChange = alias(change, "locked_change");
        const lockedTicket = alias(ticket, "locked_ticket");
        await db
          .select({ id: lockedChange.id })
          .from(lockedChange)
          .innerJoin(lockedTicket, eq(lockedTicket.id, lockedChange.ticketId))
          .where(eq(lockedTicket.id, ticketID))
          .for("update", { of: [lockedChange, lockedTicket] });
        const [savedTicket] = await db
          .select({ projectID: ticket.projectId })
          .from(ticket)
          .where(eq(ticket.id, ticketID))
          .for("update");
        if (!savedTicket) throw new CommandError("not-found", "Ticket not found");
        await projectAuthorityIn(transaction, userID, savedTicket.projectID);
        const [delivery] = await db
          .select({ id: change.id })
          .from(change)
          .where(and(eq(change.ticketId, ticketID), eq(change.state, "delivering")));
        if (delivery)
          throw new CommandError(
            "conflict",
            "Wait for the approved Delivery to finish before moving this Ticket to Trash",
          );
        await db
          .update(ticket)
          .set({
            trashedAt: sql<Date>`COALESCE(${ticket.trashedAt},now())`,
            trashedBy: sql<string>`COALESCE(${ticket.trashedBy},${userID})`,
            version: sql<number>`CASE WHEN ${ticket.trashedAt} IS NULL THEN ${ticket.version}+1 ELSE ${ticket.version} END`,
            trashStopPending: true,
            trashError: null,
            updatedAt: sql<Date>`now()`,
          })
          .where(eq(ticket.id, ticketID));
        const cancelledVerifications = await db
          .update(verificationRecord)
          .set({
            state: "cancelled",
            completedAt: sql<Date>`COALESCE(${verificationRecord.completedAt},now())`,
            updatedAt: sql<Date>`now()`,
          })
          .where(
            and(
              inArray(
                verificationRecord.changeId,
                db.select({ id: change.id }).from(change).where(eq(change.ticketId, ticketID)),
              ),
              inArray(verificationRecord.state, ["pending", "runner-starting", "running"]),
            ),
          )
          .returning({ changeId: verificationRecord.changeId });
        await notifyInvalidation(transaction, [
          ...ticketInvalidationEvents({
            projectId: savedTicket.projectID,
            ticketId: ticketID,
            planning: true,
            conversation: true,
          }),
          ...cancelledVerifications.flatMap((row) =>
            changeInvalidationEvents({
              projectId: savedTicket.projectID,
              changeId: row.changeId,
              ticketId: ticketID,
            }),
          ),
        ]);
      });
      void reconcile(ticketID);
    },
    async restore(ticketID: string, userID: string, expectedVersion: number) {
      return database.client.begin(async (transaction) => {
        const db = drizzleTransaction(transaction);
        const [saved] = await db
          .select({
            projectID: ticket.projectId,
            pending: ticket.trashStopPending,
            version: ticket.version,
          })
          .from(ticket)
          .where(eq(ticket.id, ticketID));
        if (!saved) throw new CommandError("not-found", "Ticket not found");
        await projectAuthorityIn(transaction, userID, saved.projectID);
        if (saved.version !== expectedVersion)
          throw new CommandError("conflict", "Ticket changed. Refresh Trash before restoring.");
        if (saved.pending)
          throw new CommandError(
            "conflict",
            "Wait for Workspace stop confirmation before restoring",
          );
        const [restored] = await db
          .update(ticket)
          .set({
            trashedAt: null,
            trashedBy: null,
            trashError: null,
            version: sql<number>`${ticket.version}+1`,
            updatedAt: sql<Date>`now()`,
          })
          .where(
            and(
              eq(ticket.id, ticketID),
              eq(ticket.version, expectedVersion),
              eq(ticket.trashStopPending, false),
              isNotNull(ticket.trashedAt),
            ),
          )
          .returning({ id: ticket.id });
        if (!restored) {
          const [again] = await db
            .select({ trashedAt: ticket.trashedAt, pending: ticket.trashStopPending })
            .from(ticket)
            .where(eq(ticket.id, ticketID));
          if (again?.trashedAt)
            throw new CommandError(
              "conflict",
              again.pending
                ? "Wait for Workspace stop confirmation before restoring"
                : "Ticket changed. Refresh Trash before restoring.",
            );
        }
        await notifyTicket(transaction, saved.projectID, ticketID);
      });
    },
    async recover() {
      const tickets = await database.db
        .select({ id: ticket.id })
        .from(ticket)
        .where(and(isNotNull(ticket.trashedAt), eq(ticket.trashStopPending, true)));
      for (const t of tickets) void reconcile(t.id);
    },
    close() {
      closed = true;
    },
  };
}

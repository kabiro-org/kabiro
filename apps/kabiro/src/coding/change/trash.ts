import { and, eq, inArray, isNotNull, isNull, sql } from "drizzle-orm";
import type { createDatabase, DbExecutor } from "#db/client";
import {
  agentTurnInvalidationEvents,
  changeInvalidationEvents,
  notifyInvalidation,
  ticketInvalidationEvents,
} from "#db/invalidation";
import { agentTurn, change, ticket, verification as verificationRecord } from "#db/schema";
import { projectAuthorityIn } from "../../platform/access/authority";
import { CommandError } from "../../shared/command-error";
import { notifyTicketIn, stopChangeWork } from "./dependencies";

export function createTicketTrashController(
  database: ReturnType<typeof createDatabase>,
  runtime: { stop(id: string): Promise<unknown> },
  agent: { stop(id: string): Promise<unknown> },
  verification: { stopForTrash(id: string): Promise<void> },
) {
  const running = new Set<string>();
  let closed = false;

  const unstoppedAttempts = (ticketID: string, executor: DbExecutor = database.db) =>
    executor.execute<{ id: string }>(sql`
      SELECT a.id FROM kabiro.runtime_attempt a
      LEFT JOIN kabiro.development_workspace w ON w.id = a.workspace_id
      LEFT JOIN kabiro.verification v ON v.id = a.verification_id
      JOIN kabiro.change c ON c.id = COALESCE(a.change_id, v.change_id)
      WHERE c.ticket_id = ${ticketID}
        AND (w.kind = 'ticket' OR a.isolated_kind = 'verification')
        AND a.state <> 'stopped'`);

  async function reconcile(ticketID: string) {
    if (closed || running.has(ticketID)) return;
    running.add(ticketID);
    try {
      const stoppedTurns = await database.db
        .update(agentTurn)
        .set({
          state: "stopped",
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
      if (stoppedTurns.length)
        await notifyInvalidation(
          database.db,
          stoppedTurns.flatMap((row) => agentTurnInvalidationEvents(row)),
        );
      const changes = await database.db
        .select({ id: change.id })
        .from(change)
        .where(eq(change.ticketId, ticketID));
      await stopChangeWork(changes.map((i) => agent.stop(i.id)));
      await stopChangeWork(changes.map((i) => verification.stopForTrash(i.id)));
      await stopChangeWork((await unstoppedAttempts(ticketID)).map((i) => runtime.stop(i.id)));
      if (closed) return;
      const [row] = await database.db
        .select({ projectId: ticket.projectId })
        .from(ticket)
        .where(and(eq(ticket.id, ticketID), isNotNull(ticket.trashedAt)));
      if (row) await notifyTicketIn(database.db, row.projectId, ticketID);
    } catch {
      /* Unstopped attempts remain observable in runtime_attempt and retry on recovery. */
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
          .returning({ projectID: ticket.projectId });
        if (!saved) throw new CommandError("not-found", "Ticket not found");
        await projectAuthorityIn(tx, userID, saved.projectID);
        const changes = await tx
          .select({ id: change.id, state: change.state })
          .from(change)
          .where(eq(change.ticketId, ticketID));
        if (changes.some((r) => r.state === "delivering"))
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
              inArray(
                verificationRecord.changeId,
                tx.select({ id: change.id }).from(change).where(eq(change.ticketId, ticketID)),
              ),
              inArray(verificationRecord.state, ["pending", "runner-starting", "running"]),
            ),
          )
          .returning({ changeId: verificationRecord.changeId });
        await notifyInvalidation(tx, [
          ...ticketInvalidationEvents({
            projectId: saved.projectID,
            ticketId: ticketID,
            planning: true,
            conversation: true,
          }),
          ...cancelledVerifications.flatMap((r) =>
            changeInvalidationEvents({
              projectId: saved.projectID,
              changeId: r.changeId,
              ticketId: ticketID,
            }),
          ),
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
        if ((await unstoppedAttempts(ticketID, tx)).length)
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
      const tickets = await database.db.execute<{ id: string }>(sql`
        SELECT DISTINCT t.id FROM kabiro.ticket t
        JOIN kabiro.change c ON c.ticket_id = t.id
        LEFT JOIN kabiro.verification v ON v.change_id = c.id
        JOIN kabiro.runtime_attempt a ON a.change_id = c.id OR a.verification_id = v.id
        LEFT JOIN kabiro.development_workspace w ON w.id = a.workspace_id
        WHERE t.trashed_at IS NOT NULL
          AND (w.kind = 'ticket' OR a.isolated_kind = 'verification')
          AND a.state <> 'stopped'`);
      for (const row of tickets) void reconcile(row.id);
    },
    close() {
      closed = true;
    },
  };
}

import { and, eq, inArray, isNotNull, sql as query } from "drizzle-orm";
import type { createDatabase, DbExecutor } from "#db/client";
import { notifyChangeById } from "#db/invalidation";
import { ticket, verification, workspace } from "#db/schema";
import type { RuntimeHub } from "../../coding/runtime/api";
import { CommandError } from "../../shared/command-error";
import { type ActiveRun, activeRuns } from "../active-runs";
import { createAttemptOpenCodeClient, interruptOpenCodeSession } from "./opencode-adapter";
import { buildTurnObservation, changeOutcomeScope } from "./turn-observation";

type Database = ReturnType<typeof createDatabase>;

export async function requireStoppedAgentInputsIn(db: DbExecutor, workspaceID: string) {
  const [ws] = await db
    .select({ ticketId: workspace.ticketId, deliveryState: ticket.deliveryState })
    .from(workspace)
    .innerJoin(ticket, eq(ticket.id, workspace.ticketId))
    .where(and(eq(workspace.id, workspaceID), eq(workspace.kind, "ticket")))
    .limit(1);
  if (
    ws?.ticketId &&
    (activeRuns.hasActiveChange(ws.ticketId) ||
      ws.deliveryState === "building" ||
      ws.deliveryState === "reviewing")
  )
    throw new CommandError(
      "conflict",
      "Confirm the current Coding input and queued work before stopping compute. The original Actor and Source were retained.",
    );
}

export function createChangeAgentStop(database: Database, hub: RuntimeHub) {
  return {
    async persist(
      ticketID: string,
      origin: "user" | "authority-loss" = "user",
      tx: DbExecutor = database.db,
    ) {
      const summary =
        origin === "user"
          ? "Stopped by the user"
          : "Stopped because execution authority could not be renewed";
      const run = activeRuns.byChange(ticketID);
      const [admitted] = await tx
        .select({ grant: ticket.codingAdmission })
        .from(ticket)
        .where(eq(ticket.id, ticketID));
      const reviewID =
        run?.reviewId ?? (admitted?.grant?.kind === "review" ? admitted.grant.commandId : null);
      if (run) {
        run.abort.abort();
        activeRuns.finish(run.id, {
          scope: changeOutcomeScope(ticketID),
          observation: buildTurnObservation(run, "stopped", summary),
        });
      }
      const updated = await tx
        .update(ticket)
        .set({
          deliveryState: "stopped",
          deliveryError: null,
          codingAdmission: null,
          updatedAt: query`now()`,
        })
        .where(
          and(
            eq(ticket.id, ticketID),
            inArray(ticket.deliveryState, ["building", "reviewing"]),
            run?.id || admitted?.grant?.id
              ? eq(
                  query<string>`${ticket.codingAdmission}->>'id'`,
                  run?.id ?? admitted?.grant?.id ?? "",
                )
              : query`${ticket.codingAdmission} is null`,
          ),
        )
        .returning({ id: ticket.id });
      if (updated.length || run) await notifyChangeById(tx, ticketID);
      if (updated.length && reviewID)
        await tx
          .update(verification)
          .set({ reviewState: "incomplete", updatedAt: query`now()` })
          .where(
            and(
              eq(verification.ticketId, ticketID),
              eq(verification.reviewId, reviewID),
              eq(verification.reviewState, "running"),
            ),
          );
      return run;
    },

    async confirm(ticketID: string, stoppedRun?: ActiveRun) {
      const [current] = await database.db
        .select({
          workspaceID: workspace.id,
          sessionID: ticket.opencodeSessionId,
        })
        .from(ticket)
        .innerJoin(workspace, and(eq(workspace.ticketId, ticket.id), eq(workspace.kind, "ticket")))
        .where(and(eq(ticket.id, ticketID), isNotNull(ticket.opencodeSessionId)))
        .limit(1);
      const sessionID = stoppedRun?.sessionId ?? current?.sessionID;
      const attemptID = stoppedRun?.attemptId ?? current?.workspaceID;
      if (sessionID && attemptID && hub.connected(attemptID)) {
        const client = createAttemptOpenCodeClient(hub, attemptID);
        const result = await interruptOpenCodeSession(client, sessionID);
        if (result === "unconfirmed")
          throw new CommandError(
            "unavailable",
            "OpenCode stop is not confirmed. Observe its native execution before stopping compute.",
          );
      }
    },
  };
}

export async function waitForBuildSandbox(
  attemptID: string,
  observe: () => Promise<{
    active: boolean;
    runtimeAttemptID: string | null;
    runtimeState: string | null;
  }>,
  closed: () => boolean,
  hub: Pick<RuntimeHub, "waitForUpdate"> & Partial<Pick<RuntimeHub, "connected">>,
  signal?: AbortSignal,
) {
  while (!closed()) {
    const cur = await observe();
    if (!cur.active) throw new CommandError("conflict", "Implementation startup was stopped");
    if (cur.runtimeAttemptID !== attemptID)
      throw new CommandError(
        "conflict",
        "The recorded Sandbox generation changed before Build dispatch",
      );
    if (cur.runtimeState === "ready" && (hub.connected ? hub.connected(attemptID) : true)) return;
    if (cur.runtimeState === "failed" || cur.runtimeState === "stopped")
      throw new Error("Ticket Sandbox failed before OpenCode became ready");
    await hub.waitForUpdate(attemptID, 1_000, signal);
  }
  throw new CommandError("conflict", "Implementation startup was stopped");
}

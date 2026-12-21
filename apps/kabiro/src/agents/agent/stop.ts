import { and, eq, inArray, isNotNull, sql as query } from "drizzle-orm";
import type { createDatabase, DbExecutor } from "#db/client";
import { notifyChangeById } from "#db/invalidation";
import { ticket, workspace } from "#db/schema";
import type { RuntimeHub } from "../../coding/runtime/api";
import { createRecordedOpenCodeUsage } from "../../platform/usage/api";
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
  const usage = createRecordedOpenCodeUsage(database);
  return {
    async persist(
      ticketID: string,
      origin: "user" | "authority-loss" = "user",
    ): Promise<ActiveRun | undefined> {
      const summary =
        origin === "user"
          ? "Stopped by the user"
          : "Stopped because execution authority could not be renewed";
      const run = activeRuns.byChange(ticketID);
      if (run) {
        run.abort.abort();
        activeRuns.finish(run.id, {
          scope: changeOutcomeScope(ticketID),
          observation: buildTurnObservation(run, "stopped", summary),
        });
      }
      const updated = await database.db
        .update(ticket)
        .set({ deliveryState: "failed", deliveryError: null, updatedAt: query`now()` })
        .where(
          and(eq(ticket.id, ticketID), inArray(ticket.deliveryState, ["building", "reviewing"])),
        )
        .returning({ id: ticket.id });
      if (updated.length || run) await notifyChangeById(database.db, ticketID);
      return run;
    },

    async confirm(ticketID: string, stoppedRun?: ActiveRun) {
      const [current] = await database.db
        .select({
          workspaceID: workspace.id,
          workspaceState: workspace.state,
          sessionID: ticket.opencodeSessionId,
        })
        .from(ticket)
        .innerJoin(workspace, and(eq(workspace.ticketId, ticket.id), eq(workspace.kind, "ticket")))
        .where(and(eq(ticket.id, ticketID), isNotNull(ticket.opencodeSessionId)))
        .limit(1);
      const sessionID = stoppedRun?.sessionId ?? current?.sessionID;
      const attemptID = stoppedRun?.attemptId ?? current?.workspaceID;
      if (
        sessionID &&
        attemptID &&
        current?.workspaceState === "ready" &&
        hub.connected(attemptID)
      ) {
        const client = createAttemptOpenCodeClient(hub, attemptID);
        try {
          const res = await interruptOpenCodeSession(client, sessionID);
          if (res !== "absent" && stoppedRun?.promptId) {
            const inbox = await client.session.inbox.list({ sessionID }).catch(() => []);
            if (inbox.some((i) => i.id === stoppedRun.promptId))
              await client.session.inbox
                .cancel({ sessionID, inboxID: stoppedRun.promptId })
                .catch(() => {});
          }
          if (stoppedRun && res !== "absent")
            await usage.drain(stoppedRun.id, client, sessionID).catch(() => {});
        } catch {}
      }
      if (stoppedRun) await usage.settle(stoppedRun.id).catch(() => {});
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
  wait:
    | (() => Promise<unknown>)
    | { hub: Pick<RuntimeHub, "waitForUpdate">; signal?: AbortSignal; timeoutMS?: number } = () =>
    Bun.sleep(1_000),
) {
  const waitOnce =
    typeof wait === "function"
      ? wait
      : () => wait.hub.waitForUpdate(attemptID, wait.timeoutMS ?? 1_000, wait.signal);
  while (!closed()) {
    const current = await observe();
    if (!current.active) throw new CommandError("conflict", "Implementation startup was stopped");
    if (current.runtimeAttemptID !== attemptID)
      throw new CommandError(
        "conflict",
        "The recorded Sandbox generation changed before Build dispatch",
      );
    if (current.runtimeState === "ready")
      return { runtimeAttemptID: attemptID, runtimeState: "ready" as const };
    if (current.runtimeState === "failed" || current.runtimeState === "stopped")
      throw new Error("Ticket Sandbox failed before OpenCode became ready");
    await waitOnce();
  }
  throw new CommandError("conflict", "Implementation startup was stopped");
}

export type CodingRuntimeShutdown = (attemptID: string) => Promise<void>;

export function createCodingRuntimeShutdown(
  database: Database,
  hub: RuntimeHub,
  usage: Pick<
    ReturnType<typeof createRecordedOpenCodeUsage>,
    "drainAttempt" | "markUnavailable"
  > = createRecordedOpenCodeUsage(database),
): CodingRuntimeShutdown {
  return async (attemptID) => {
    if (hub.connected(attemptID)) {
      try {
        return await usage.drainAttempt(attemptID, createAttemptOpenCodeClient(hub, attemptID));
      } catch {}
    }
    await usage.markUnavailable(attemptID);
  };
}

import { and, eq, sql as expression, isNotNull, ne, not, type SQL } from "drizzle-orm";
import { type createDatabase, type DatabaseTransaction, drizzleTransaction } from "#db/client";
import { notifyChangeById } from "#db/invalidation";
import { agentTurn, change as changeTable, runtimeAttempt, ticket } from "#db/schema";
import type { createRuntimeController, RuntimeHub } from "../../coding/runtime/api";
import type { RuntimeAttemptView } from "../../coding/runtime/types";
import type { createRecordedOpenCodeUsage } from "../../platform/usage/record-opencode";
import { CommandError } from "../../shared/command-error";
import { observedNativeSkillIds } from "../skills/api";
import type { createBuildBrowserController } from "./browser-controller";
import type { createAgentCandidates } from "./candidate-agent";
import type { createChangeAdmission } from "./change-admission";
import { createOpenCodeClient } from "./opencode-adapter";
import { waitForBuildSandbox } from "./runtime-lifecycle";
import type { createSessionArchives } from "./session-archive";
import type { createChangeAgentStop } from "./stop";
import type { createAgentTurnStore } from "./turn-store";

export type Database = ReturnType<typeof createDatabase>;

export type RuntimeController = {
  startPersisted(changeID: string, userID: string): Promise<RuntimeAttemptView | null>;
  get?(attemptID: string): Promise<RuntimeAttemptView | null>;
  processAction?: ReturnType<typeof createRuntimeController>["processAction"];
};

export type AgentRow = {
  changeID: string;
  projectID: string;
  ticketID: string;
  ticketTitle: string;
  branchName: string;
  baseSHA: string;
  headSHA: string | null;
  runtimeAttemptID: string;
  runtimeState: string;
  state: "starting" | "working" | "waiting" | "stopped" | "failed" | "committed";
  sessionID: string | null;
  sessionConfirmed: boolean;
  implementationSessionID: string | null;
  implementationSessionConfirmed: boolean;
  activeInboxID: string | null;
  lastError: string | null;
  activeTurnID: string | null;
  stopPending: boolean;
  stopID: string | null;
};

export type AgentBrowser = ReturnType<typeof createBuildBrowserController>;

export type AgentAdmission = ReturnType<typeof createChangeAdmission>;
export type AgentTurnStore = ReturnType<typeof createAgentTurnStore>;
export type AgentUsageJournal = ReturnType<typeof createRecordedOpenCodeUsage>;
export type AgentSessionArchives = ReturnType<typeof createSessionArchives>;
export type AgentCandidates = ReturnType<typeof createAgentCandidates>;
export type AgentStop = ReturnType<typeof createChangeAgentStop>;

export type AgentActivity = {
  isClosed(): boolean;
  signal: AbortSignal;
  notifyActivity(changeID?: string): void;
  bindActivity(changeID: string, attemptID?: string): void;
  subscribeActivity(changeID: string, notify: () => void): () => void;
  subscribeAttemptEvents(attemptID: string, listener: (type: string) => void): () => void;
  run(work: Promise<void>): void;
  shutdown(): Promise<void>;
};

export type RenewExecution = (turnID: string, ownerToken: string) => Promise<boolean>;
export type ReconcileStop = (
  changeID: string,
  runtimeReady?: boolean,
  expectedStopID?: string,
) => Promise<void>;
export type MonitorTurn = (
  changeID: string,
  userID: string,
  turnID: string,
  ownerToken: string,
) => Promise<void>;
export type ExecuteTurn = (turnID: string) => Promise<void>;

export function opencode(hub: RuntimeHub, attemptID: string) {
  return createOpenCodeClient((request, path) => hub.request(attemptID, "agent", request, path));
}

export async function awaitConfiguredModel(
  client: ReturnType<typeof opencode>,
  modelID: string,
  authorized: () => Promise<boolean>,
) {
  const deadline = Date.now() + 60_000;
  while (Date.now() < deadline) {
    if (!(await authorized()))
      throw new CommandError(
        "conflict",
        "Implementation startup was stopped or its authority changed",
      );
    try {
      await client.server.info({ signal: AbortSignal.timeout(2_000) });
      if (!(await authorized()))
        throw new CommandError("conflict", "Build authority changed during startup");
      const models = await client.model.list(undefined, { signal: AbortSignal.timeout(2_000) });
      if (models.data.some((model) => model.providerID === "kabiro" && model.id === modelID))
        return;
    } catch (cause) {
      if (cause instanceof CommandError) throw cause;
      // Only read-only readiness probes retry. No Session or prompt has been dispatched.
    }
    await Bun.sleep(500);
  }
  throw new Error(
    "OpenCode and the configured Kabiro model did not become ready. The IDE remains available.",
  );
}

export async function readAgentRow(
  database: Database,
  changeID: string,
  sql: Database["client"] | DatabaseTransaction = database.client,
): Promise<AgentRow | null> {
  const rows = await drizzleTransaction(sql)
    .select({
      changeID: changeTable.id,
      projectID: changeTable.projectId,
      ticketID: changeTable.ticketId,
      ticketTitle: ticket.title,
      branchName: changeTable.branchName,
      baseSHA: changeTable.baseSha,
      headSHA: changeTable.headSha,
      runtimeAttemptID: changeTable.sessionRuntimeAttemptId,
      runtimeState: runtimeAttempt.state,
      state: changeTable.sessionState,
      sessionID: changeTable.opencodeSessionId,
      sessionConfirmed: expression<boolean>`(${changeTable.meta}->>'sessionNativeSessionConfirmedAt') IS NOT NULL`,
      implementationSessionID: expression<
        string | null
      >`COALESCE(${changeTable.meta}->>'sessionImplementationSessionId',${changeTable.opencodeSessionId})`,
      implementationSessionConfirmed: expression<boolean>`COALESCE(${changeTable.meta}->>'sessionImplementationSessionConfirmedAt',${changeTable.meta}->>'sessionNativeSessionConfirmedAt') IS NOT NULL`,
      activeInboxID: expression<string | null>`${changeTable.meta}->>'sessionActiveInboxId'`,
      lastError: expression<string | null>`${changeTable.meta}->>'sessionLastError'`,
      activeTurnID: changeTable.sessionActiveTurnId,
      stopPending: changeTable.sessionStopPending,
      stopID: expression<string | null>`${changeTable.meta}->>'sessionStopId'`,
    })
    .from(changeTable)
    .innerJoin(ticket, eq(ticket.id, changeTable.ticketId))
    .innerJoin(runtimeAttempt, eq(runtimeAttempt.id, changeTable.sessionRuntimeAttemptId))
    .where(and(eq(changeTable.id, changeID), isNotNull(changeTable.sessionState)));
  const row = rows[0];
  if (!row?.runtimeAttemptID || !row.state) return null;
  return { ...row, runtimeAttemptID: row.runtimeAttemptID, state: row.state };
}

export async function confirmNativeSession(
  database: Database,
  changeID: string,
  turnID: string,
  attemptID: string,
  sessionID: string,
) {
  const confirmed = await database.db
    .update(changeTable)
    .set({
      meta: expression`${changeTable.meta} || jsonb_build_object(
        'sessionNativeSessionConfirmedAt', COALESCE(${changeTable.meta}->>'sessionNativeSessionConfirmedAt', now()::text),
        'sessionImplementationSessionConfirmedAt', CASE WHEN (${changeTable.meta}->>'sessionImplementationSessionId') = ${sessionID}::text
          THEN COALESCE(${changeTable.meta}->>'sessionImplementationSessionConfirmedAt', now()::text)
          ELSE ${changeTable.meta}->>'sessionImplementationSessionConfirmedAt' END
      )`,
    })
    .where(
      and(
        eq(changeTable.id, changeID),
        eq(changeTable.sessionActiveTurnId, turnID),
        eq(changeTable.sessionRuntimeAttemptId, attemptID),
        eq(changeTable.opencodeSessionId, sessionID),
        ne(changeTable.sessionState, "stopped"),
        not(changeTable.sessionStopPending),
      ),
    )
    .returning({ id: changeTable.id });
  if (confirmed.length !== 1)
    throw new CommandError("conflict", "Native Session confirmation no longer matches this Build");
  await notifyChangeById(database.db, changeID);
}

export async function readCurrentChange(database: Database, changeID: string) {
  const rows = await database.db
    .select({
      changeID: changeTable.id,
      runtimeAttemptID: changeTable.runtimeAttemptId,
      branchName: changeTable.branchName,
      declaredApps: expression<string[]>`COALESCE(${runtimeAttempt.declaredApps},'[]'::jsonb)`,
      runtimeState: runtimeAttempt.state,
      changeState: changeTable.state,
    })
    .from(changeTable)
    .leftJoin(runtimeAttempt, eq(runtimeAttempt.id, changeTable.runtimeAttemptId))
    .where(eq(changeTable.id, changeID));
  const change = rows[0];
  if (!change) throw new CommandError("not-found", "Change not found");
  if (!["active", "starting"].includes(change.changeState)) {
    if (
      change.changeState === "failed" &&
      ["failed", "stopped"].includes(change.runtimeState ?? "")
    )
      throw new CommandError(
        "unavailable",
        "The Ticket Workspace failed to start. Source is retained. Retry the interrupted operation from this Ticket.",
      );
    throw new CommandError("conflict", "Change is not active");
  }
  return change;
}

export async function awaitReadyChange(
  database: Database,
  changeID: string,
  turnID: string,
  attemptID: string,
  isClosed: () => boolean,
) {
  return waitForBuildSandbox(
    attemptID,
    async () => {
      const session = await readAgentRow(database, changeID);
      const change = await readCurrentChange(database, changeID);
      return {
        active:
          session?.state === "starting" && session.activeTurnID === turnID && !session.stopPending,
        runtimeAttemptID: change.runtimeAttemptID,
        runtimeState: change.runtimeState,
      };
    },
    isClosed,
  );
}

export async function markSessionFailedIn(
  sql: Database["client"] | DatabaseTransaction,
  changeID: string,
  lastError: string,
  where: SQL | undefined,
  notifyAlways = false,
) {
  const updated = await drizzleTransaction(sql)
    .update(changeTable)
    .set({
      sessionState: "failed",
      meta: expression`${changeTable.meta} || jsonb_build_object('sessionLastError', ${lastError}::text)`,
      sessionUpdatedAt: expression`now()`,
    })
    .where(where)
    .returning({ id: changeTable.id });
  if (notifyAlways || updated.length > 0) await notifyChangeById(sql, changeID);
}

export async function recordNativeSkillLoads(
  database: Database,
  turns: AgentTurnStore,
  turnID: string,
  ownerToken: string,
  promptID: string | null,
  messages: readonly unknown[],
) {
  if (!promptID) return;
  const [turn] = await database.db
    .select({
      ids: expression<
        string[]
      >`ARRAY(SELECT jsonb_array_elements_text(${agentTurn.authority}->'skillRevisionIds'))`,
    })
    .from(agentTurn)
    .where(eq(agentTurn.id, turnID));
  const loaded = [...new Set(observedNativeSkillIds(messages, promptID, turn?.ids ?? []))];
  if (loaded.length) {
    const encoded = JSON.stringify(loaded);
    await turns.validateExecution(turnID, ownerToken, async (sql) => {
      await drizzleTransaction(sql)
        .update(agentTurn)
        .set({
          meta: expression`jsonb_set(
            ${agentTurn.meta},
            '{loadedSkillRevisionIds}',
            COALESCE(${agentTurn.meta}->'loadedSkillRevisionIds', '[]'::jsonb) || COALESCE(
              (SELECT jsonb_agg(item ORDER BY ord)
               FROM jsonb_array_elements(${encoded}::jsonb) WITH ORDINALITY AS elem(item, ord)
               WHERE NOT (COALESCE(${agentTurn.meta}->'loadedSkillRevisionIds', '[]'::jsonb) ? (item #>> '{}'))),
              '[]'::jsonb
            ),
            true
          )`,
        })
        .where(
          and(
            eq(agentTurn.id, turnID),
            expression`NOT (COALESCE(${agentTurn.meta}->'loadedSkillRevisionIds', '[]'::jsonb) ?& ARRAY(SELECT jsonb_array_elements_text(${encoded}::jsonb)))`,
          ),
        );
    });
  }
}

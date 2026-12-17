import { and, eq, sql as expression, isNotNull, ne, type SQL } from "drizzle-orm";
import type { createDatabase, DbExecutor } from "#db/client";
import { notifyChangeById } from "#db/invalidation";
import { agentTurn, change as changeTable, runtimeAttempt, ticket } from "#db/schema";
import type { TurnObservation } from "#domain/conversation";
import type { createRuntimeController, RuntimeHub } from "../../coding/runtime/api";
import type { RuntimeAttemptView } from "../../coding/runtime/contracts";
import type { createRecordedOpenCodeUsage } from "../../platform/usage/record-opencode";
import {
  CommandError,
  plainErrorMessage,
  plainFailureMessage,
  unreachableMessage,
} from "../../shared/command-error";
import { observedNativeSkillIds } from "../skills/api";
import { appendLoadedSkillRevisionIdsIn, type createAgentTurnStore } from "../turn-authority/api";
import type { createBuildBrowserController } from "./browser-controller";
import type { createAgentCandidates } from "./candidate-agent";
import type { createChangeAdmission } from "./change-admission";
import type { createSessionArchives } from "./session-archive";
import { type createChangeAgentStop, waitForBuildSandbox } from "./stop";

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

export type MonitorTurn = (
  changeID: string,
  userID: string,
  turnID: string,
  known?: { promptID?: string; sessionID?: string; signal?: AbortSignal },
) => Promise<void>;
export type ExecuteTurn = (turnID: string) => Promise<void>;

export async function readAgentRow(
  database: Database,
  changeID: string,
  db: DbExecutor = database.db,
): Promise<AgentRow | null> {
  const rows = await db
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
  hub?: Pick<RuntimeHub, "waitForUpdate">,
  signal?: AbortSignal,
) {
  return waitForBuildSandbox(
    attemptID,
    async () => {
      const [session, change] = await Promise.all([
        readAgentRow(database, changeID),
        readCurrentChange(database, changeID),
      ]);
      return {
        active: session?.state === "starting" && session.activeTurnID === turnID,
        runtimeAttemptID: change.runtimeAttemptID,
        runtimeState: change.runtimeState,
      };
    },
    isClosed,
    hub ? { hub, ...(signal ? { signal } : {}) } : undefined,
  );
}

export async function markSessionFailedIn(
  db: DbExecutor,
  changeID: string,
  lastError: string,
  where: SQL | undefined,
  notifyAlways = false,
) {
  const updated = await db
    .update(changeTable)
    .set({
      sessionState: "failed",
      meta: expression`${changeTable.meta} || jsonb_build_object('sessionLastError', ${lastError}::text)`,
      sessionUpdatedAt: expression`now()`,
    })
    .where(where)
    .returning({ id: changeTable.id });
  if (notifyAlways || updated.length > 0) await notifyChangeById(db, changeID);
}

export async function recordNativeSkillLoads(
  database: Database,
  turnID: string,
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
    await database.db.transaction((tx) => appendLoadedSkillRevisionIdsIn(tx, turnID, loaded));
  }
}

export function projectFailureNotice(turn: Pick<TurnObservation, "state" | "summary">) {
  if (turn.state === "stopped")
    return "This response was stopped. Your input is saved; no request was resent.";
  return `${turn.summary ?? "The assistant could not finish this response. Your input is saved."} No request was resent. Send a new message when you are ready to continue.`;
}

export function bounded(value: string, limit: number) {
  return value.length <= limit ? value : `${value.slice(0, limit - 1)}…`;
}

function rawError(value: unknown) {
  if (value instanceof Error) return value.message;
  if (value && typeof value === "object") {
    if ("message" in value && typeof value.message === "string") return value.message;
    if ("data" in value && value.data && typeof value.data === "object") {
      if ("message" in value.data && typeof value.data.message === "string")
        return value.data.message;
    }
  }
  return typeof value === "string"
    ? value
    : "The agent stopped unexpectedly. Your work is safe. Retry to continue.";
}

export function readableError(value: unknown, context?: "tool" | "browser") {
  const raw = rawError(value);
  const failure = plainFailureMessage(raw);
  if (!context || raw.startsWith("Kabiro Coding allowance paused subsequent inference."))
    return failure;
  const plain = plainErrorMessage(raw);
  if (
    failure !== plain ||
    plain === unreachableMessage ||
    (plain === raw &&
      /\bmcp\b.*(?:connect|transport)|\bconnection (?:closed|failed|failure)\b|\bnot connected\b/i.test(
        raw,
      ))
  ) {
    return context === "browser"
      ? "Kabiro could not confirm the browser tool result. Check the browser connection and inspect the App before another UI action. Do not replay an unconfirmed UI mutation."
      : "Kabiro could not confirm the tool result. Check the tool connection and its current state before another action.";
  }
  return plain;
}

export function createAgentCommitTransport(
  database: ReturnType<typeof createDatabase>,
  hub: RuntimeHub,
) {
  return async (
    attemptID: string,
    operation: Record<string, string> & {
      operationId: string;
      action: "git-prepare-commit" | "git-prepare-integration" | "git-push";
      expectedSha: string;
      commitSha?: string;
      branch?: string;
    },
  ) => {
    const [active] = await database.db
      .select({ id: agentTurn.id })
      .from(agentTurn)
      .innerJoin(changeTable, eq(changeTable.id, agentTurn.changeId))
      .where(
        and(
          eq(agentTurn.id, operation.operationId),
          eq(agentTurn.state, "completed"),
          eq(changeTable.sessionActiveTurnId, operation.operationId),
          eq(changeTable.sessionState, "waiting"),
        ),
      );
    if (!active)
      throw new CommandError("conflict", "Build commit authority changed before dispatch");
    return hub.parentOperation(attemptID, operation);
  };
}

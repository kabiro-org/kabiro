import {
  and,
  eq,
  sql as expression,
  inArray,
  isNotNull,
  isNull,
  ne,
  notExists,
  type SQL,
} from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";
import type { createDatabase, DbExecutor } from "#db/client";
import { notifyChangeById } from "#db/invalidation";
import { candidateReview, change as changeTable, runtimeAttempt, ticket } from "#db/schema";
import type { AgentTurnRecord } from "#domain/agent-execution";
import type { TurnObservation } from "#domain/conversation";
import type { createRuntimeController, RuntimeHub } from "../../coding/runtime/api";
import type { RuntimeAttemptView } from "../../coding/runtime/contracts";
import type { createRecordedOpenCodeUsage } from "../../platform/usage/api";
import {
  CommandError,
  plainErrorMessage,
  plainFailureMessage,
  unreachableMessage,
} from "../../shared/command-error";
import type { createAgentTurnStore } from "../turn-authority/api";
import type { createBuildBrowserController } from "./browser-controller";
import type { createChangeAdmission } from "./change-admission";
import {
  connectOpenCodeBrowser,
  connectOpenCodeSources,
  type createOpenCodeClient,
  syncOpenCodeInputGuidance,
} from "./opencode-adapter";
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
  lastError: string | null;
  activeTurnID: string | null;
};
export type AgentBrowser = ReturnType<typeof createBuildBrowserController>;
export type AgentAdmission = ReturnType<typeof createChangeAdmission>;
export type AgentIntent = Awaited<ReturnType<AgentAdmission["intent"]>>;
export type CurrentChange = Awaited<ReturnType<typeof readCurrentChange>>;
export type AgentTurnStore = ReturnType<typeof createAgentTurnStore>;
export type AgentUsageJournal = ReturnType<typeof createRecordedOpenCodeUsage>;
export type AgentSessionArchives = ReturnType<typeof createSessionArchives>;
export type AgentCandidates = { commitTurn(turnID: string): Promise<void> };
export type AgentStop = ReturnType<typeof createChangeAgentStop>;
export type AgentActivity = {
  isClosed(): boolean;
  signal: AbortSignal;
  notifyActivity(changeID?: string): void;
  bindActivity(changeID: string, attemptID?: string): void;
  subscribeActivity(changeID: string, notify: () => void): () => void;
  subscribeAttemptEvents(attemptID: string, listener: (type: string) => void): () => void;
  run(work: Promise<void>, changeID?: string): void;
  shutdown(): Promise<void>;
};
export type ObserveTurnOptions =
  | { recover: true }
  | { recover?: false; changeID: string; promptID?: string; signal?: AbortSignal };
export type ObserveTurn = (turnID: string, options: ObserveTurnOptions) => Promise<void>;
export type ExecuteTurn = (turnID: string) => Promise<void>;
export type DispatchFlags = { dispatched: boolean; promptSubmitted: boolean };

export const workingChangeSet = () => ({
  sessionState: "working" as const,
  meta: expression`${changeTable.meta} || jsonb_build_object('sessionLastError', NULL::text)`,
  sessionUpdatedAt: expression`now()`,
});

const implementationSessionExpr = expression<string | null>`CASE
  WHEN ${changeTable.opencodeSessionId} LIKE 'ses_kabiro_review_%' THEN (
    SELECT t.coding_session_id FROM kabiro.agent_turn t
    WHERE t.change_id = ${changeTable.id}
      AND t.coding_session_id IS NOT NULL
      AND (t.authority->'review') IS NULL
    ORDER BY t.created_at DESC, t.id DESC LIMIT 1
  )
  ELSE ${changeTable.opencodeSessionId}
END`;

const confirmedSessionExpr = (sessionExpr: SQL) => expression<boolean>`(
  ${sessionExpr} IS NOT NULL AND (
    (${changeTable.sessionState} IN ('working', 'waiting', 'committed') AND ${changeTable.opencodeSessionId} = ${sessionExpr})
    OR EXISTS(
      SELECT 1 FROM kabiro.agent_turn t
      WHERE t.change_id = ${changeTable.id}
        AND t.coding_session_id = ${sessionExpr}
        AND t.state IN ('dispatching', 'running', 'completed', 'stopped')
    )
  )
)`;

export async function readAgentRow(
  database: Database,
  changeID: string,
  db: DbExecutor = database.db,
): Promise<AgentRow | null> {
  const [row] = await db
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
      sessionConfirmed: confirmedSessionExpr(expression`${changeTable.opencodeSessionId}`),
      implementationSessionID: implementationSessionExpr,
      implementationSessionConfirmed: confirmedSessionExpr(implementationSessionExpr),
      lastError: expression<string | null>`${changeTable.meta}->>'sessionLastError'`,
      activeTurnID: changeTable.sessionActiveTurnId,
    })
    .from(changeTable)
    .innerJoin(ticket, eq(ticket.id, changeTable.ticketId))
    .innerJoin(runtimeAttempt, eq(runtimeAttempt.id, changeTable.sessionRuntimeAttemptId))
    .where(and(eq(changeTable.id, changeID), isNotNull(changeTable.sessionState)));
  if (!row?.runtimeAttemptID || !row.state) return null;
  return { ...row, runtimeAttemptID: row.runtimeAttemptID, state: row.state };
}

export async function readCurrentChange(database: Database, changeID: string) {
  const [row] = await database.db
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
  if (!row) throw new CommandError("not-found", "Change not found");
  if (!["active", "starting"].includes(row.changeState)) {
    if (row.changeState === "failed" && ["failed", "stopped"].includes(row.runtimeState ?? ""))
      throw new CommandError(
        "unavailable",
        "The Ticket Workspace failed to start. Source is retained. Retry the interrupted operation from this Ticket.",
      );
    throw new CommandError("conflict", "Change is not active");
  }
  return row;
}

export const awaitReadyChange = (
  database: Database,
  changeID: string,
  turnID: string,
  attemptID: string,
  isClosed: () => boolean,
  hub?: Pick<RuntimeHub, "waitForUpdate">,
  signal?: AbortSignal,
) =>
  waitForBuildSandbox(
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
      submittedCommitSha: expression`CASE WHEN EXISTS(
        SELECT 1 FROM kabiro.agent_turn t
        WHERE t.id = ${changeTable.sessionActiveTurnId} AND t.authority->'review' IS NOT NULL
      ) THEN ${changeTable.submittedCommitSha} ELSE NULL END`,
      meta: expression`${changeTable.meta} || jsonb_build_object('sessionLastError', ${lastError}::text)`,
      sessionUpdatedAt: expression`now()`,
    })
    .where(where)
    .returning({ id: changeTable.id });
  if (notifyAlways || updated.length > 0) await notifyChangeById(db, changeID);
}

export async function failTurnSession(
  deps: { database: Database; turns: AgentTurnStore; isClosed(): boolean },
  turnID: string,
  owned: AgentTurnRecord | null,
  cause: unknown,
  options?: { dispatchFlags?: DispatchFlags },
) {
  if (deps.isClosed() || !owned || !("changeId" in owned.command)) return;
  const changeID = owned.command.changeId;
  const summary = bounded(readableError(cause), 2_000);
  const flags = options?.dispatchFlags;
  const isReviewTurn = owned.authority.mode === "build" && Boolean(owned.authority.review);
  const markFailedIn = async (sql: DbExecutor) => {
    if (!isReviewTurn)
      await sql
        .update(changeTable)
        .set({ submittedCommitSha: null })
        .where(eq(changeTable.id, changeID));
    await markSessionFailedIn(
      sql,
      changeID,
      summary,
      and(
        eq(changeTable.id, changeID),
        eq(changeTable.sessionActiveTurnId, turnID),
        flags
          ? inArray(changeTable.sessionState, ["starting", "working"])
          : ne(changeTable.sessionState, "stopped"),
      ),
      !isReviewTurn,
    );
  };
  const changed =
    !flags || flags.dispatched
      ? await deps.turns.settle(turnID, "failed", summary, undefined, markFailedIn)
      : (await deps.turns.failPending(turnID, summary, markFailedIn)) ||
        (await deps.turns.settle(turnID, "failed", summary, undefined, markFailedIn));
  if (
    !changed ||
    !flags ||
    flags.promptSubmitted ||
    owned.authority.mode !== "build" ||
    !owned.authority.review
  )
    return;
  const superseding = alias(candidateReview, "superseding_review");
  await deps.database.db
    .update(candidateReview)
    .set({ state: "incomplete", completedAt: expression`now()` })
    .from(changeTable)
    .where(
      and(
        eq(candidateReview.id, owned.authority.review.reviewId),
        eq(candidateReview.turnId, turnID),
        eq(candidateReview.changeId, changeTable.id),
        eq(changeTable.id, changeID),
        inArray(candidateReview.state, ["pending", "running"]),
        isNull(candidateReview.result),
        isNull(candidateReview.completedAt),
        isNull(changeTable.cancelRequestedAt),
        inArray(changeTable.state, ["starting", "active", "failed"]),
        notExists(
          deps.database.db
            .select({ id: superseding.id })
            .from(superseding)
            .where(eq(superseding.supersedesId, candidateReview.id)),
        ),
      ),
    );
}

export function classifyAgentTurn(
  messages: readonly {
    readonly id: string;
    readonly type: string;
    readonly completed?: number;
    readonly time?: { readonly created: number; readonly completed?: number };
    readonly finish?: string;
    readonly error?: unknown;
  }[],
  activeMessageID: string | null,
  sessionRunning: boolean,
) {
  if (!activeMessageID || sessionRunning) return { state: "pending" as const };
  const userIndex = messages.findIndex((m) => m.type === "user" && m.id === activeMessageID);
  if (userIndex < 0) return { state: "pending" as const };
  // The pinned API returns newest-first messages; only the interval after this exact input belongs to it.
  const interval = messages.slice(0, userIndex);
  if (interval.some((m) => m.type === "user")) return { state: "pending" as const };
  const assistant = interval.find((m) => m.type === "assistant");
  if (!(assistant?.completed ?? assistant?.time?.completed)) return { state: "pending" as const };
  if (assistant.error || assistant.finish === "error")
    return { state: "failed" as const, error: assistant.error };
  if (assistant.finish === "stop") return { state: "succeeded" as const };
  if (["length", "content-filter", "unknown"].includes(assistant.finish ?? ""))
    return { state: "failed" as const, error: `OpenCode stopped with ${assistant.finish}` };
  return { state: "pending" as const };
}

export async function prepareOpenCodeTurnSession(params: {
  client: ReturnType<typeof createOpenCodeClient>;
  intent: AgentIntent;
  browser: AgentBrowser | undefined;
  turnID: string;
  isReview: boolean;
  afterConfirm?: () => Promise<void>;
}): Promise<void> {
  const { client, intent, browser, turnID, isReview } = params;
  await Promise.all([
    syncOpenCodeInputGuidance(client, intent),
    ...(isReview
      ? [
          client.session.instructions.entry.put({
            sessionID: intent.sessionID,
            key: "kabiro-review-policy",
            value: intent.text,
          }),
        ]
      : []),
    (async () => {
      const grant = await browser?.prepare(turnID);
      if (!grant) return;
      await Promise.all([
        connectOpenCodeBrowser(client, grant.runtimeEndpoint, grant.runtimeBearer),
        ...(isReview
          ? []
          : [connectOpenCodeSources(client, grant.runtimeEndpoint, grant.runtimeBearer)]),
      ]);
    })(),
    params.afterConfirm?.(),
  ]);
}

export const projectFailureNotice = (turn: Pick<TurnObservation, "state" | "summary">) =>
  turn.state === "stopped"
    ? "This response was stopped. Your input is saved; no request was resent."
    : `${turn.summary ?? "The assistant could not finish this response. Your input is saved."} No request was resent. Send a new message when you are ready to continue.`;

export const bounded = (value: string, limit: number) =>
  value.length <= limit ? value : `${value.slice(0, limit - 1)}…`;

export function readableError(value: unknown, context?: "tool" | "browser") {
  const raw =
    value instanceof Error
      ? value.message
      : value && typeof value === "object"
        ? "message" in value && typeof value.message === "string"
          ? value.message
          : "data" in value &&
              value.data &&
              typeof value.data === "object" &&
              "message" in value.data &&
              typeof value.data.message === "string"
            ? value.data.message
            : "The agent stopped unexpectedly. Your work is safe. Retry to continue."
        : typeof value === "string"
          ? value
          : "The agent stopped unexpectedly. Your work is safe. Retry to continue.";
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
  )
    return context === "browser"
      ? "Kabiro could not confirm the browser tool result. Check the browser connection and inspect the App before another UI action. Do not replay an unconfirmed UI mutation."
      : "Kabiro could not confirm the tool result. Check the tool connection and its current state before another action.";
  return plain;
}

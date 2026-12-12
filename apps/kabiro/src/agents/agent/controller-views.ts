import { and, desc, eq, sql as expression, gt, inArray, isNotNull } from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";
import { drizzleTransaction } from "#db/client";
import { agentTurn, change as changeTable, runtimeAttempt, ticketConversation } from "#db/schema";
import type { RuntimeHub } from "../../coding/runtime/api";
import { projectDevelopmentAuthorityIn } from "../../platform/access/authority";
import { CommandError } from "../../shared/command-error";
import type { AgentTodoItem } from "./contracts";
import {
  type AgentActivity,
  type AgentSessionArchives,
  type Database,
  opencode,
  readAgentRow,
} from "./controller-types";
import { createCodingContexts } from "./conversation-contexts";
import {
  extractOpenCodeTodos,
  navigationMessages,
  projectMessages,
  readOpenCodePageMessages,
} from "./message-projection";
import { bounded } from "./native-errors";
import { readOpenCodeWorkspace } from "./opencode-adapter";
import { observeOpenCodeUsage } from "./opencode-helpers";
import { readTurnObservation } from "./turn-observation";

const ZOD_FAILURE_REPLACEMENT =
  "Kabiro encountered an unexpected validation response from the runtime or cluster. Check the installation status before retrying.";

function sanitizeFailureMessage(message: string | null | undefined): string | null {
  if (!message) return message ?? null;
  const trimmed = message.trim();
  const start = trimmed.indexOf("[{");
  if (start === -1 || !trimmed.endsWith("]")) return message;
  try {
    const parsed: unknown = JSON.parse(trimmed.slice(start));
    if (
      Array.isArray(parsed) &&
      parsed.length > 0 &&
      parsed.every(
        (issue) =>
          issue &&
          typeof issue === "object" &&
          "code" in issue &&
          "path" in issue &&
          "message" in issue,
      )
    ) {
      const prefix = trimmed.slice(0, start).trim();
      return prefix ? `${prefix} ${ZOD_FAILURE_REPLACEMENT}` : ZOD_FAILURE_REPLACEMENT;
    }
  } catch {
    // Not a serialized ZodError array; preserve original message.
  }
  return message;
}

export type AgentViewsDeps = {
  database: Database;
  hub: RuntimeHub;
  archives: AgentSessionArchives;
  activity: AgentActivity;
};

type TurnObservation = Awaited<ReturnType<typeof readTurnObservation>>;
type SessionRow = NonNullable<Awaited<ReturnType<typeof readAgentRow>>>;
type TurnIntentRow = {
  turnID: string;
  commandID: string;
  sessionID: string;
  promptID: string;
  bootstrap: boolean;
  text: string | null;
  at: number;
};

type ComputeWaitReason = "compute-capacity" | "accounting-incomplete" | "coding-budget-used" | null;

function projectAdmittedMessages(intents: TurnIntentRow[]) {
  return intents.toReversed().flatMap((intent) =>
    !intent.bootstrap && intent.text !== null
      ? [
          {
            id: intent.promptID,
            commandId: intent.commandID,
            role: "user" as const,
            text: bounded(intent.text, 8_000),
            at: intent.at,
          },
        ]
      : [],
  );
}

const NO_SESSION_STATE: Record<string, "stopped" | "failed"> = {
  stopped: "stopped",
  failed: "failed",
  uncertain: "failed",
};

function resolveSessionViewState(
  session: SessionRow,
  turn: TurnObservation,
  preparingNewTurn: boolean,
  failed: boolean,
) {
  if (preparingNewTurn) return "starting" as const;
  if (session.state === "stopped") return "stopped" as const;
  if (failed) return "failed" as const;
  return turn?.state === "pending" || turn?.state === "dispatching"
    ? ("starting" as const)
    : session.state;
}

function buildSessionView(
  session: SessionRow,
  turn: TurnObservation,
  displayRuntimeState: string,
  runtimeConnected: boolean,
  computeWait: ComputeWaitReason,
  transcriptArchive: Awaited<ReturnType<AgentSessionArchives["status"]>>,
  commitSHA: string | null,
  messages: ReturnType<typeof projectMessages>,
  admittedMessages: ReturnType<typeof projectAdmittedMessages>,
  todos: AgentTodoItem[],
  messagesAvailable: boolean,
  includeNavigation: boolean,
) {
  const failed = turn?.state === "uncertain" || turn?.state === "failed";
  const preparingNewTurn = Boolean(
    turn &&
      turn.id !== session.activeTurnID &&
      (turn.state === "pending" || turn.state === "dispatching"),
  );
  const rawError =
    turn?.state === "uncertain"
      ? `Execution outcome uncertain. Stop or resolve this turn before new Build work. ${turn.summary ?? ""}`
      : failed
        ? (turn?.summary ?? session.lastError)
        : preparingNewTurn
          ? null
          : session.lastError;
  return {
    computeWait,
    transcriptArchive,
    state: resolveSessionViewState(session, turn, preparingNewTurn, failed),
    turn,
    runtimeState: displayRuntimeState,
    lastError: sanitizeFailureMessage(rawError),
    commitSHA,
    messages: navigationMessages(messages, includeNavigation),
    ...(admittedMessages.length ? { admittedMessages } : {}),
    ...(todos.length ? { todos } : {}),
    messagesAvailable,
    sessionAvailable: Boolean(
      session.implementationSessionID && session.implementationSessionConfirmed,
    ),
    runtimeConnected,
    stopPending: !preparingNewTurn && session.stopPending,
    stopId: !preparingNewTurn && session.stopPending ? session.stopID : null,
  };
}

export function createAgentViews(deps: AgentViewsDeps) {
  const { database, hub, archives, activity } = deps;

  async function retainedMessages(conversationID: string, contextID?: string) {
    const [conversation] = await database.db
      .select({ contexts: ticketConversation.contexts })
      .from(ticketConversation)
      .where(eq(ticketConversation.id, conversationID))
      .limit(1);
    const match = conversation?.contexts.find(
      (item) =>
        item.archivedSession !== undefined &&
        (contextID === undefined ? item.original : item.id === contextID),
    );
    if (!match?.changeId) return;
    const archived =
      match.archivedSession &&
      typeof match.archivedSession === "object" &&
      !Array.isArray(match.archivedSession)
        ? (match.archivedSession as Record<string, unknown>)
        : null;
    const currentID =
      typeof archived?.["opencode_session_id"] === "string"
        ? archived["opencode_session_id"]
        : null;
    const confirmed =
      archived?.["native_session_confirmed_at"] != null ||
      archived?.["implementation_session_confirmed_at"] != null;
    const originalAttemptID =
      typeof archived?.["runtime_attempt_id"] === "string" ? archived["runtime_attempt_id"] : null;
    const original = alias(runtimeAttempt, "original");
    const current = alias(runtimeAttempt, "current");
    const [resolved] = await database.db
      .select({
        changeID: changeTable.id,
        attemptID: current.id,
      })
      .from(changeTable)
      .leftJoin(
        original,
        originalAttemptID ? eq(original.id, originalAttemptID) : expression<boolean>`false`,
      )
      .leftJoin(
        current,
        and(
          eq(current.id, changeTable.runtimeAttemptId),
          eq(current.state, "ready"),
          eq(current.workspaceId, original.workspaceId),
          isNotNull(current.workspaceId),
        ),
      )
      .where(eq(changeTable.id, match.changeId))
      .limit(1);
    if (!resolved) return;
    const context = {
      changeID: resolved.changeID,
      id: match.id,
      original: match.original,
      nativeID: match.nativeSessionId,
      currentID,
      confirmed,
      attemptID: resolved.attemptID,
    };
    if (!context.confirmed) return { messages: [], messagesAvailable: true };
    if (!context.attemptID || !hub.connected(context.attemptID))
      return archives.retainedMessages(context.id).catch(() => undefined);
    const intents = await database.db
      .select({
        promptID: expression<string>`${agentTurn.codingPromptId}`,
        text: expression<
          string | null
        >`CASE WHEN ${agentTurn.input}->>'kind'='change-start' THEN NULL ELSE ${agentTurn.input}->>'text' END`,
      })
      .from(agentTurn)
      .where(
        and(
          eq(agentTurn.changeId, context.changeID),
          isNotNull(agentTurn.codingPromptId),
          expression`${agentTurn.input}->>'contextId' IS NOT DISTINCT FROM ${context.original ? null : context.id}::text`,
        ),
      );
    try {
      const client = opencode(hub, context.attemptID);
      const messages = (
        await Promise.all(
          [
            ...new Set(
              [context.nativeID, context.currentID].filter((id): id is string => Boolean(id)),
            ),
          ].map((sessionID) =>
            client.message
              .list({ sessionID, limit: 100 }, { signal: AbortSignal.timeout(2_000) })
              .then((page) =>
                projectMessages(
                  page,
                  new Map(intents.map((intent) => [intent.promptID, intent.text])),
                ),
              ),
          ),
        )
      ).flat();
      return {
        messages: [...new Map(messages.map((message) => [message.id, message])).values()].sort(
          (a, b) => a.at - b.at,
        ),
        messagesAvailable: true,
      };
    } catch {
      return archives.retainedMessages(context.id).catch(() => undefined);
    }
  }

  async function readComputeWaitReason(changeID: string) {
    const [waiting] = await database.db
      .select({
        reason: expression<ComputeWaitReason>`${runtimeAttempt.meta}->>'computeWaitReason'`,
      })
      .from(runtimeAttempt)
      .innerJoin(changeTable, eq(runtimeAttempt.id, changeTable.runtimeAttemptId))
      .where(eq(changeTable.id, changeID));
    return waiting?.reason ?? null;
  }

  async function readHistoryIntents(changeID: string): Promise<TurnIntentRow[]> {
    return database.db
      .select({
        turnID: agentTurn.id,
        commandID: agentTurn.commandId,
        sessionID: expression<string>`${agentTurn.codingSessionId}`,
        promptID: expression<string>`${agentTurn.codingPromptId}`,
        bootstrap: expression<boolean>`${agentTurn.input}->>'kind'='change-start'`,
        text: expression<string | null>`${agentTurn.input}->>'text'`,
        at: expression<number>`EXTRACT(EPOCH FROM ${agentTurn.createdAt})::float8 * 1000`,
      })
      .from(agentTurn)
      .where(
        and(
          eq(agentTurn.changeId, changeID),
          isNotNull(agentTurn.codingPromptId),
          expression`${agentTurn.input}->>'contextId' IS NOT DISTINCT FROM (${database.db
            .select({
              contextID: expression<
                string | null
              >`${ticketConversation.activeCodingContextId}::text`,
            })
            .from(ticketConversation)
            .innerJoin(changeTable, eq(changeTable.ticketId, ticketConversation.ticketId))
            .where(eq(changeTable.id, changeID))})`,
        ),
      )
      .orderBy(
        desc(expression<string | null>`(${agentTurn.meta}->>'codingIntentCreatedAt')::timestamptz`),
        desc(agentTurn.id),
      )
      .limit(100);
  }

  async function readSessionSnapshot(changeID: string, turn: TurnObservation) {
    // Capture Session and turn commit summary in one read snapshot so native
    // history latency cannot split that outcome. Release the pooled connection
    // before any native transcript request.
    return database.client.begin("isolation level repeatable read read only", async (sql) => {
      const session = await readAgentRow(database, changeID, sql);
      const db = drizzleTransaction(sql);
      const [emptyCommit] =
        turn?.state === "completed"
          ? await db
              .select({
                summary: expression<string | null>`${agentTurn.meta}->>'emptyCommitSummary'`,
              })
              .from(agentTurn)
              .where(
                and(
                  eq(agentTurn.id, turn.id),
                  eq(agentTurn.changeId, changeID),
                  expression`(${agentTurn.meta}->>'emptyCommitSummary') IS NOT NULL`,
                ),
              )
          : [];
      return { session, emptyCommit };
    });
  }

  async function resolveActivityRuntime(changeID: string, session: SessionRow) {
    let activityAttemptID = session.runtimeAttemptID;
    let activityRuntimeState = session.runtimeState;
    let displayRuntimeState = session.runtimeState;
    if (session.sessionID && ["failed", "stopped"].includes(session.runtimeState)) {
      const current = alias(runtimeAttempt, "current");
      const original = alias(runtimeAttempt, "original");
      const [retained] = await database.db
        .select({ id: current.id, state: current.state })
        .from(changeTable)
        .innerJoin(current, eq(current.id, changeTable.runtimeAttemptId))
        .innerJoin(original, eq(original.id, session.runtimeAttemptID))
        .where(
          and(
            eq(changeTable.id, changeID),
            inArray(changeTable.state, ["starting", "active"]),
            eq(current.changeId, changeTable.id),
            eq(original.changeId, changeTable.id),
            eq(current.workspaceId, original.workspaceId),
            isNotNull(current.workspaceId),
            gt(current.generation, original.generation),
          ),
        );
      if (retained) {
        displayRuntimeState = retained.state;
        // Saved lifecycle state is displayable before retained OpenCode history is reachable.
        if (retained.state === "ready") {
          activityAttemptID = retained.id;
          activityRuntimeState = retained.state;
        }
      }
    }
    return { activityAttemptID, activityRuntimeState, displayRuntimeState };
  }

  async function loadLiveSessionMessages(
    activityAttemptID: string,
    session: SessionRow & { sessionID: string },
    intents: TurnIntentRow[],
    turn: TurnObservation,
    includeNavigation: boolean,
  ): Promise<{
    messages: ReturnType<typeof projectMessages>;
    todos: AgentTodoItem[];
    messagesAvailable: boolean;
  }> {
    const projectSessionPage = (
      page: unknown,
      sessionID: string,
      checkoutDirectory: string | undefined,
    ) =>
      projectMessages(
        page,
        new Map(
          intents
            .filter((intent) => intent.sessionID === sessionID)
            .map((intent) => [intent.promptID, intent.bootstrap ? null : intent.text]),
        ),
        checkoutDirectory,
      );
    try {
      const client = opencode(hub, activityAttemptID);
      const page = await client.message.list(
        { sessionID: session.sessionID, limit: 100 },
        { signal: AbortSignal.timeout(2_000) },
      );
      const checkoutDirectory = includeNavigation
        ? await readOpenCodeWorkspace(client)
            .then((workspace) => workspace.checkoutDirectory)
            .catch(() => undefined)
        : undefined;
      let messages = projectSessionPage(page, session.sessionID, checkoutDirectory);
      let todos = extractOpenCodeTodos(page);
      if (
        session.implementationSessionConfirmed &&
        session.implementationSessionID &&
        session.implementationSessionID !== session.sessionID
      ) {
        const implementationPage = await client.message
          .list(
            { sessionID: session.implementationSessionID, limit: 100 },
            { signal: AbortSignal.timeout(2_000) },
          )
          .catch(() => null);
        if (implementationPage) {
          messages = [
            ...projectSessionPage(
              implementationPage,
              session.implementationSessionID,
              checkoutDirectory,
            ),
            ...messages,
          ].sort((a, b) => a.at - b.at);
          todos = extractOpenCodeTodos([
            ...readOpenCodePageMessages(implementationPage),
            ...readOpenCodePageMessages(page),
          ]);
        }
      }
      if (turn) {
        const intent = intents.find(
          (item) => item.sessionID === session.sessionID && item.turnID === turn.id,
        );
        if (intent) turn.usage = observeOpenCodeUsage(page.data, intent.promptID);
      }
      return { messages, todos, messagesAvailable: true };
    } catch {
      // Unavailable live activity must not block persisted completion or Stop state.
      return { messages: [], todos: [], messagesAvailable: false };
    }
  }

  async function resolveSessionMessages(
    changeID: string,
    history: boolean,
    includeNavigation: boolean,
    activityAttemptID: string,
    activityRuntimeState: string,
    session: SessionRow,
    intents: TurnIntentRow[],
    turn: TurnObservation,
  ) {
    if (!history || !session.sessionConfirmed || !session.sessionID) {
      return {
        messages: [] as ReturnType<typeof projectMessages>,
        todos: [] as AgentTodoItem[],
        messagesAvailable: false,
      };
    }
    if (activityRuntimeState === "ready") {
      const live = await loadLiveSessionMessages(
        activityAttemptID,
        { ...session, sessionID: session.sessionID },
        intents,
        turn,
        includeNavigation,
      );
      if (live.messagesAvailable) return live;
    }
    if (turn?.state === "completed" && turn.id === session.activeTurnID) {
      const retained = await archives
        .retainedMessages({
          changeID,
          turnID: turn.id,
          runtimeAttemptID: session.runtimeAttemptID,
          sessionID: session.sessionID,
        })
        .catch(() => undefined);
      if (retained) return { ...retained, todos: [] as AgentTodoItem[] };
    }
    return {
      messages: [] as ReturnType<typeof projectMessages>,
      todos: [] as AgentTodoItem[],
      messagesAvailable: false,
    };
  }

  async function get(changeID: string, turnID?: string, history = true, includeNavigation = true) {
    const transcriptArchive = await archives.status(changeID);
    const waitingReason = await readComputeWaitReason(changeID);
    const turn = await readTurnObservation(database, { changeID, ...(turnID ? { turnID } : {}) });
    // Retain the native refusal as retry evidence, not an automatic-wait
    // promise for an already settled Turn.
    const computeWait =
      turn?.state === "pending" || turn?.state === "dispatching" ? waitingReason : null;
    const intents = history ? await readHistoryIntents(changeID) : [];
    const admittedMessages = projectAdmittedMessages(intents);
    const { session, emptyCommit } = await readSessionSnapshot(changeID, turn);
    // Project only this exact Turn's empty commit, never a newer candidate's
    // diagnostic onto historical turns or back into immutable turn history.
    if (turn && emptyCommit?.summary) turn.summary = emptyCommit.summary;
    if (!session) {
      activity.bindActivity(changeID);
      return {
        state: turn ? (NO_SESSION_STATE[turn.state] ?? ("starting" as const)) : ("idle" as const),
        turn,
        lastError: sanitizeFailureMessage(turn?.summary),
        messages: [],
        ...(admittedMessages.length ? { admittedMessages } : {}),
        messagesAvailable: true,
        sessionAvailable: false,
        runtimeConnected: false,
        stopPending: false,
        stopId: null,
        computeWait,
        transcriptArchive,
      };
    }
    const { activityAttemptID, activityRuntimeState, displayRuntimeState } =
      await resolveActivityRuntime(changeID, session);
    activity.bindActivity(
      changeID,
      session.sessionConfirmed && session.sessionID && activityRuntimeState === "ready"
        ? activityAttemptID
        : undefined,
    );
    const { messages, todos, messagesAvailable } = await resolveSessionMessages(
      changeID,
      history,
      includeNavigation,
      activityAttemptID,
      activityRuntimeState,
      session,
      intents,
      turn,
    );
    return buildSessionView(
      session,
      turn,
      displayRuntimeState,
      hub.connected(activityAttemptID),
      computeWait,
      transcriptArchive,
      session.headSHA,
      messages,
      admittedMessages,
      todos,
      messagesAvailable,
      includeNavigation,
    );
  }

  async function newConversation(
    changeID: string,
    userID: string,
    commandID: string,
    expectedContextID: string | null,
  ) {
    await database.client.begin(async (sql) => {
      const [change] = await drizzleTransaction(sql)
        .select({ projectID: changeTable.projectId })
        .from(changeTable)
        .where(eq(changeTable.id, changeID));
      if (!change) throw new CommandError("not-found", "Change not found");
      await projectDevelopmentAuthorityIn(sql, userID, change.projectID);
    });
    const snapshot = await get(changeID, undefined, true, true);
    return createCodingContexts(database)(changeID, userID, commandID, expectedContextID, {
      messages: snapshot.messages,
      admittedMessages: snapshot.admittedMessages ?? [],
      messagesAvailable: snapshot.messagesAvailable,
      turn: snapshot.turn ?? null,
    });
  }

  return {
    retainedMessages,
    newConversation,
    get,
  };
}

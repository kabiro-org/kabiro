import { and, desc, eq, sql as expression, gt, inArray, isNotNull } from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";
import {
  agentTurn,
  change as changeTable,
  conversationContext,
  runtimeAttempt,
  ticketConversation,
} from "#db/schema";
import type { RuntimeHub } from "../../coding/runtime/api";
import { projectDevelopmentAuthorityIn } from "../../platform/access/authority";
import { CommandError } from "../../shared/command-error";
import type { AgentTodoItem } from "./contracts";
import {
  type AgentActivity,
  type AgentSessionArchives,
  bounded,
  type Database,
  readAgentRow,
} from "./controller-types";
import { createCodingContexts } from "./conversation-contexts";
import {
  extractOpenCodeTodos,
  navigationMessages,
  type projectMessages,
  readOpenCodePageMessages,
} from "./message-projection";
import {
  createAttemptOpenCodeClient,
  observeOpenCodeUsage,
  readOpenCodeWorkspace,
} from "./opencode-adapter";
import {
  listOpenCodeSessionMessages,
  parseArchivedSessionFields,
  readTurnPromptInputs,
} from "./session-archive";
import { readTurnObservation } from "./turn-observation";

const ZOD_FAILURE_REPLACEMENT =
  "Kabiro encountered an unexpected validation response from the runtime or cluster. Check the installation status before retrying.";
const NO_SESSION_STATE: Record<string, "stopped" | "failed"> = {
  stopped: "stopped",
  failed: "failed",
};

export type AgentViewsDeps = {
  database: Database;
  hub: RuntimeHub;
  archives: AgentSessionArchives;
  activity: AgentActivity;
  onBeforeSessionRead?: (() => Promise<void> | void) | undefined;
};

type TurnObservation = Awaited<ReturnType<typeof readTurnObservation>>;
type SessionRow = NonNullable<Awaited<ReturnType<typeof readAgentRow>>>;
type ComputeWaitReason = "compute-capacity" | "accounting-incomplete" | null;
type TurnIntentRow = {
  turnID: string;
  commandID: string;
  sessionID: string;
  promptID: string;
  bootstrap: boolean;
  text: string | null;
  at: number;
};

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
        (i) => i && typeof i === "object" && "code" in i && "path" in i && "message" in i,
      )
    ) {
      const prefix = trimmed.slice(0, start).trim();
      return prefix ? `${prefix} ${ZOD_FAILURE_REPLACEMENT}` : ZOD_FAILURE_REPLACEMENT;
    }
  } catch {
    /* preserve non-JSON message */
  }
  return message;
}

export function createAgentViews(deps: AgentViewsDeps) {
  const { database, hub, archives, activity } = deps;
  const inFlightViews = new Map<string, Promise<Awaited<ReturnType<typeof loadView>>>>();

  async function retainedMessages(conversationID: string, contextID?: string) {
    const [match] = await database.db
      .select({
        id: conversationContext.id,
        changeId: conversationContext.changeId,
        original: conversationContext.original,
        nativeSessionId: conversationContext.nativeSessionId,
        archivedSession: conversationContext.archivedSession,
      })
      .from(conversationContext)
      .where(
        and(
          eq(conversationContext.conversationId, conversationID),
          isNotNull(conversationContext.archivedSession),
          contextID === undefined
            ? eq(conversationContext.original, true)
            : eq(conversationContext.id, contextID),
        ),
      )
      .limit(1);
    if (!match?.changeId) return;
    const archived = parseArchivedSessionFields(
      match.archivedSession &&
        typeof match.archivedSession === "object" &&
        !Array.isArray(match.archivedSession)
        ? (match.archivedSession as Record<string, unknown>)
        : null,
    );
    const original = alias(runtimeAttempt, "original");
    const current = alias(runtimeAttempt, "current");
    const [resolved] = await database.db
      .select({ changeID: changeTable.id, attemptID: current.id })
      .from(changeTable)
      .leftJoin(
        original,
        archived.runtimeAttemptID
          ? eq(original.id, archived.runtimeAttemptID)
          : expression<boolean>`false`,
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
    if (!archived.confirmed) return { messages: [], messagesAvailable: true };
    if (!resolved.attemptID || !hub.connected(resolved.attemptID)) {
      return archives.retainedMessages(match.id).catch(() => undefined);
    }
    const promptInputs = await readTurnPromptInputs(database, {
      changeID: resolved.changeID,
      contextID: match.original ? null : match.id,
    });
    try {
      const client = createAttemptOpenCodeClient(hub, resolved.attemptID);
      const sessionIDs = [
        ...new Set(
          [match.nativeSessionId, archived.opencodeSessionID].filter((id): id is string =>
            Boolean(id),
          ),
        ),
      ];
      const all = (
        await Promise.all(
          sessionIDs.map((sid) =>
            listOpenCodeSessionMessages(client, sid, promptInputs).then((r) => r.messages),
          ),
        )
      ).flat();
      return {
        messages: [...new Map(all.map((m) => [m.id, m])).values()].sort((a, b) => a.at - b.at),
        messagesAvailable: true,
      };
    } catch {
      return archives.retainedMessages(match.id).catch(() => undefined);
    }
  }

  async function loadLiveSessionMessages(
    attemptID: string,
    session: SessionRow & { sessionID: string },
    intents: TurnIntentRow[],
    turn: TurnObservation,
    includeNavigation: boolean,
  ) {
    const promptInputsFor = (sid: string) =>
      new Map(
        intents
          .filter((i) => i.sessionID === sid)
          .map((i) => [i.promptID, i.bootstrap ? null : i.text]),
      );
    try {
      const client = createAttemptOpenCodeClient(hub, attemptID);
      const checkoutDirectoryPromise = includeNavigation
        ? readOpenCodeWorkspace(client)
            .then((w) => w.checkoutDirectory)
            .catch(() => undefined)
        : Promise.resolve(undefined);
      const checkoutOption = includeNavigation
        ? { checkoutDirectory: () => checkoutDirectoryPromise }
        : undefined;
      const implSessionID =
        session.implementationSessionConfirmed &&
        session.implementationSessionID &&
        session.implementationSessionID !== session.sessionID
          ? session.implementationSessionID
          : null;
      const [primary, impl] = await Promise.all([
        listOpenCodeSessionMessages(
          client,
          session.sessionID,
          promptInputsFor(session.sessionID),
          checkoutOption,
        ),
        implSessionID
          ? listOpenCodeSessionMessages(
              client,
              implSessionID,
              promptInputsFor(implSessionID),
              checkoutOption ?? {},
            ).catch(() => null)
          : Promise.resolve(null),
      ]);
      const messages = impl
        ? [...impl.messages, ...primary.messages].sort((a, b) => a.at - b.at)
        : primary.messages;
      const todos = extractOpenCodeTodos(
        impl
          ? [...readOpenCodePageMessages(impl.page), ...readOpenCodePageMessages(primary.page)]
          : primary.page,
      );
      if (turn) {
        const intent = intents.find(
          (i) => i.sessionID === session.sessionID && i.turnID === turn.id,
        );
        if (intent) turn.usage = observeOpenCodeUsage(primary.page.data, intent.promptID);
      }
      return { messages, todos, messagesAvailable: true };
    } catch {
      return {
        messages: [] as ReturnType<typeof projectMessages>,
        todos: [] as AgentTodoItem[],
        messagesAvailable: false,
      };
    }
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
        if (retained.state === "ready") {
          activityAttemptID = retained.id;
          activityRuntimeState = retained.state;
        }
      }
    }
    return { activityAttemptID, activityRuntimeState, displayRuntimeState };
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
    const empty = {
      messages: [] as ReturnType<typeof projectMessages>,
      todos: [] as AgentTodoItem[],
      messagesAvailable: false,
    };
    if (!history || !session.sessionConfirmed || !session.sessionID) return empty;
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
    return empty;
  }

  function resolveViewState(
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
    resolved: {
      messages: ReturnType<typeof projectMessages>;
      todos: AgentTodoItem[];
      messagesAvailable: boolean;
    },
    admittedMessages: Array<{
      id: string;
      commandId: string;
      role: "user";
      text: string;
      at: number;
    }>,
    includeNavigation: boolean,
  ) {
    const failed = turn?.state === "failed";
    const preparingNewTurn = Boolean(
      turn &&
        turn.id !== session.activeTurnID &&
        (turn.state === "pending" || turn.state === "dispatching"),
    );
    const rawError = failed
      ? (turn?.summary ?? session.lastError)
      : preparingNewTurn
        ? null
        : session.lastError;
    return {
      computeWait,
      state: resolveViewState(session, turn, preparingNewTurn, failed),
      turn,
      runtimeState: displayRuntimeState,
      lastError: sanitizeFailureMessage(rawError),
      commitSHA: session.headSHA,
      messages: navigationMessages(resolved.messages, includeNavigation),
      ...(admittedMessages.length ? { admittedMessages } : {}),
      ...(resolved.todos.length ? { todos: resolved.todos } : {}),
      messagesAvailable: resolved.messagesAvailable,
      sessionAvailable: Boolean(
        session.implementationSessionID && session.implementationSessionConfirmed,
      ),
      runtimeConnected,
    };
  }

  const runBeforeSessionRead = () => deps.onBeforeSessionRead?.();

  async function loadView(
    changeID: string,
    turnID?: string,
    history = true,
    includeNavigation = true,
  ) {
    const [[waiting], turn, intents] = await Promise.all([
      database.db
        .select({
          reason: expression<ComputeWaitReason>`${runtimeAttempt.meta}->>'computeWaitReason'`,
        })
        .from(runtimeAttempt)
        .innerJoin(changeTable, eq(runtimeAttempt.id, changeTable.runtimeAttemptId))
        .where(eq(changeTable.id, changeID)),
      readTurnObservation(database, { changeID, ...(turnID ? { turnID } : {}) }),
      history
        ? database.db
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
              desc(
                expression<
                  string | null
                >`(${agentTurn.meta}->>'codingIntentCreatedAt')::timestamptz`,
              ),
              desc(agentTurn.id),
            )
            .limit(100)
        : Promise.resolve<TurnIntentRow[]>([]),
    ]);
    const computeWait =
      turn?.state === "pending" || turn?.state === "dispatching" ? (waiting?.reason ?? null) : null;
    const admittedMessages = intents.toReversed().flatMap((i) =>
      !i.bootstrap && i.text !== null
        ? [
            {
              id: i.promptID,
              commandId: i.commandID,
              role: "user" as const,
              text: bounded(i.text, 8_000),
              at: i.at,
            },
          ]
        : [],
    );
    await runBeforeSessionRead();
    const [session, [emptyCommit]] = await Promise.all([
      readAgentRow(database, changeID),
      turn?.state === "completed"
        ? database.db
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
        : Promise.resolve([]),
    ]);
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
        computeWait,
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
    const resolved = await resolveSessionMessages(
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
      resolved,
      admittedMessages,
      includeNavigation,
    );
  }

  function get(changeID: string, turnID?: string, history = true, includeNavigation = true) {
    if (turnID !== undefined) return loadView(changeID, turnID, history, includeNavigation);
    const key = `${changeID}:${history ? 1 : 0}:${includeNavigation ? 1 : 0}`;
    const existing = inFlightViews.get(key);
    if (existing) return existing;
    const pending = loadView(changeID, undefined, history, includeNavigation).finally(() => {
      if (inFlightViews.get(key) === pending) inFlightViews.delete(key);
    });
    inFlightViews.set(key, pending);
    return pending;
  }

  return {
    retainedMessages,
    get,
    async newConversation(
      changeID: string,
      userID: string,
      commandID: string,
      expectedContextID: string | null,
    ) {
      await database.db.transaction(async (tx) => {
        const [ch] = await tx
          .select({ projectID: changeTable.projectId })
          .from(changeTable)
          .where(eq(changeTable.id, changeID));
        if (!ch) throw new CommandError("not-found", "Change not found");
        await projectDevelopmentAuthorityIn(tx, userID, ch.projectID);
      });
      const snapshot = await get(changeID, undefined, true, true);
      return createCodingContexts(database)(changeID, userID, commandID, expectedContextID, {
        messages: snapshot.messages,
        admittedMessages: snapshot.admittedMessages ?? [],
        messagesAvailable: snapshot.messagesAvailable,
        turn: snapshot.turn ?? null,
      });
    },
  };
}

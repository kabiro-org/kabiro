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
import { asRecord } from "../models/inference-contracts";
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
import { createAttemptOpenCodeClient, readOpenCodeWorkspace } from "./opencode-adapter";
import {
  listOpenCodeSessionMessages,
  parseRetainedMessages,
  readTurnPromptInputs,
} from "./session-archive";
import { readTurnObservation } from "./turn-observation";

const NO_SESSION_STATE: Record<string, "stopped" | "failed"> = {
  stopped: "stopped",
  failed: "failed",
};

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

export function createAgentViews(deps: {
  database: Database;
  hub: RuntimeHub;
  archives: AgentSessionArchives;
  activity: AgentActivity;
}) {
  const { database, hub, archives, activity } = deps;
  const inFlightViews = new Map<string, Promise<Awaited<ReturnType<typeof loadView>>>>();
  const checkoutDirectories = new Map<string, string>();

  async function resolveCheckoutDirectory(
    attemptID: string,
    client: ReturnType<typeof createAttemptOpenCodeClient>,
  ) {
    const cached = checkoutDirectories.get(attemptID);
    if (cached !== undefined) return cached;
    const dir = await readOpenCodeWorkspace(client)
      .then((w) => w.checkoutDirectory)
      .catch(() => undefined);
    if (dir !== undefined) {
      if (checkoutDirectories.size >= 128) {
        const oldest = checkoutDirectories.keys().next().value;
        if (oldest !== undefined) checkoutDirectories.delete(oldest);
      }
      checkoutDirectories.set(attemptID, dir);
    }
    return dir;
  }

  async function resolveWorkspaceAttempt(changeID: string, originalAttemptID?: string) {
    if (!originalAttemptID)
      return (
        (
          await database.db
            .select({ id: runtimeAttempt.id, state: runtimeAttempt.state })
            .from(changeTable)
            .innerJoin(runtimeAttempt, eq(runtimeAttempt.id, changeTable.runtimeAttemptId))
            .where(and(eq(changeTable.id, changeID), eq(runtimeAttempt.state, "ready")))
            .limit(1)
        )[0] ?? null
      );
    const [current, original] = [
      alias(runtimeAttempt, "current"),
      alias(runtimeAttempt, "original"),
    ];
    return (
      (
        await database.db
          .select({ id: current.id, state: current.state })
          .from(changeTable)
          .innerJoin(current, eq(current.id, changeTable.runtimeAttemptId))
          .innerJoin(original, eq(original.id, originalAttemptID))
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
          )
          .limit(1)
      )[0] ?? null
    );
  }

  async function retainedMessages(conversationID: string, contextID?: string) {
    const [match] = await database.db
      .select({
        id: conversationContext.id,
        changeId: conversationContext.changeId,
        original: conversationContext.original,
        nativeSessionId: conversationContext.nativeSessionId,
        transcript: conversationContext.transcript,
      })
      .from(conversationContext)
      .where(
        and(
          eq(conversationContext.conversationId, conversationID),
          eq(conversationContext.kind, "coding"),
          contextID === undefined
            ? eq(conversationContext.original, true)
            : eq(conversationContext.id, contextID),
        ),
      )
      .limit(1);
    if (!match?.changeId) return;
    const saved = asRecord(match.transcript);
    if (saved) {
      const messages = parseRetainedMessages(saved);
      if (messages.length > 0 || saved["messagesAvailable"] === true)
        return { messages, messagesAvailable: true };
    }
    if (!match.nativeSessionId) return;
    const attempt = await resolveWorkspaceAttempt(match.changeId);
    if (!attempt || !hub.connected(attempt.id)) return;
    try {
      const promptInputs = await readTurnPromptInputs(database, {
        changeID: match.changeId,
        contextID: match.original ? null : match.id,
      });
      const { messages } = await listOpenCodeSessionMessages(
        createAttemptOpenCodeClient(hub, attempt.id),
        match.nativeSessionId,
        promptInputs,
      );
      return { messages, messagesAvailable: true };
    } catch {
      return;
    }
  }

  async function loadLiveSessionMessages(
    attemptID: string,
    session: SessionRow & { sessionID: string },
    intents: TurnIntentRow[],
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
        ? resolveCheckoutDirectory(attemptID, client)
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
      return {
        messages: impl
          ? [...impl.messages, ...primary.messages].sort((a, b) => a.at - b.at)
          : primary.messages,
        todos: extractOpenCodeTodos(
          impl
            ? [...readOpenCodePageMessages(impl.page), ...readOpenCodePageMessages(primary.page)]
            : primary.page,
        ),
        messagesAvailable: true,
      };
    } catch {
      return {
        messages: [] as ReturnType<typeof projectMessages>,
        todos: [] as AgentTodoItem[],
        messagesAvailable: false,
      };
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
    turn: Awaited<ReturnType<typeof readTurnObservation>>,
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

  const readTurnIntents = (changeID: string) =>
    database.db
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

  async function resolveDisplayRuntime(changeID: string, session: SessionRow) {
    let [activityAttemptID, activityRuntimeState, displayRuntimeState] = [
      session.runtimeAttemptID,
      session.runtimeState,
      session.runtimeState,
    ];
    if (session.sessionID && ["failed", "stopped"].includes(session.runtimeState)) {
      const retained = await resolveWorkspaceAttempt(changeID, session.runtimeAttemptID);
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

  const resolveState = (
    session: SessionRow,
    turn: Awaited<ReturnType<typeof readTurnObservation>>,
    preparing: boolean,
    failed: boolean,
  ) =>
    preparing
      ? ("starting" as const)
      : session.state === "stopped"
        ? ("stopped" as const)
        : failed
          ? ("failed" as const)
          : turn?.state === "pending" || turn?.state === "dispatching"
            ? ("starting" as const)
            : session.state;

  const formatAdmitted = (intents: readonly TurnIntentRow[]) =>
    intents.toReversed().flatMap((i) =>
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

  function buildSessionView(
    session: SessionRow,
    turn: Awaited<ReturnType<typeof readTurnObservation>>,
    displayRuntimeState: string,
    runtimeConnected: boolean,
    computeWait: "compute-capacity" | null,
    resolved: {
      messages: ReturnType<typeof projectMessages>;
      todos: AgentTodoItem[];
      messagesAvailable: boolean;
    },
    admittedMessages: ReturnType<typeof formatAdmitted>,
    includeNavigation: boolean,
  ) {
    const failed = turn?.state === "failed";
    const preparing = Boolean(
      turn &&
        turn.id !== session.activeTurnID &&
        (turn.state === "pending" || turn.state === "dispatching"),
    );
    return {
      computeWait,
      state: resolveState(session, turn, preparing, failed),
      turn,
      runtimeState: displayRuntimeState,
      lastError:
        (failed ? (turn?.summary ?? session.lastError) : preparing ? null : session.lastError) ??
        null,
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

  const readEmptyCommit = async (
    changeID: string,
    turn: Awaited<ReturnType<typeof readTurnObservation>>,
  ) =>
    turn?.state === "completed"
      ? ((
          await database.db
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
        )[0]?.summary ?? null)
      : null;

  async function loadView(
    changeID: string,
    turnID?: string,
    history = true,
    includeNavigation = true,
  ) {
    const [[waiting], turn, intents] = await Promise.all([
      database.db
        .select({ reason: runtimeAttempt.computeWaitReason })
        .from(runtimeAttempt)
        .innerJoin(changeTable, eq(runtimeAttempt.id, changeTable.runtimeAttemptId))
        .where(eq(changeTable.id, changeID)),
      readTurnObservation(database, { changeID, ...(turnID ? { turnID } : {}) }),
      history ? readTurnIntents(changeID) : Promise.resolve<TurnIntentRow[]>([]),
    ]);
    const computeWait =
      turn?.state === "pending" || turn?.state === "dispatching" ? (waiting?.reason ?? null) : null;
    const admittedMessages = formatAdmitted(intents);
    const [session, emptySummary] = await Promise.all([
      readAgentRow(database, changeID),
      readEmptyCommit(changeID, turn),
    ]);
    if (turn && emptySummary) turn.summary = emptySummary;
    if (!session) {
      activity.bindActivity(changeID);
      return {
        state: turn ? (NO_SESSION_STATE[turn.state] ?? ("starting" as const)) : ("idle" as const),
        turn,
        lastError: turn?.summary ?? null,
        messages: [],
        ...(admittedMessages.length ? { admittedMessages } : {}),
        messagesAvailable: true,
        sessionAvailable: false,
        runtimeConnected: false,
        computeWait,
      };
    }
    const { activityAttemptID, activityRuntimeState, displayRuntimeState } =
      await resolveDisplayRuntime(changeID, session);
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
    const key = `${changeID}:${history ? 1 : 0}`;
    const existing = inFlightViews.get(key);
    const shared =
      existing ??
      (() => {
        const pending = loadView(changeID, undefined, history, true).finally(() => {
          if (inFlightViews.get(key) === pending) inFlightViews.delete(key);
        });
        inFlightViews.set(key, pending);
        return pending;
      })();
    return includeNavigation
      ? shared
      : shared.then((view) => ({
          ...view,
          messages: navigationMessages(view.messages, false),
        }));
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

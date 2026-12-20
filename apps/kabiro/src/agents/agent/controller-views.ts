import { and, desc, eq, sql as expression, gt, inArray, isNotNull } from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";
import { agentTurn, change as changeTable, runtimeAttempt } from "#db/schema";
import type { RuntimeHub } from "../../coding/runtime/api";
import type { AgentTodoItem } from "./contracts";
import {
  type AgentActivity,
  type AgentSessionArchives,
  bounded,
  type Database,
  readAgentRow,
} from "./controller-types";
import {
  extractOpenCodeTodos,
  navigationMessages,
  type projectMessages,
  readOpenCodePageMessages,
} from "./message-projection";
import { createAttemptOpenCodeClient, readOpenCodeWorkspace } from "./opencode-adapter";
import { listOpenCodeSessionMessages } from "./session-archive";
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
  const checkoutDirs = new Map<string, string>();

  async function resolveCheckoutDir(
    attemptID: string,
    client: ReturnType<typeof createAttemptOpenCodeClient>,
  ) {
    const cached = checkoutDirs.get(attemptID);
    if (cached !== undefined) return cached;
    const dir = await readOpenCodeWorkspace(client)
      .then((w) => w.checkoutDirectory)
      .catch(() => undefined);
    if (dir !== undefined) checkoutDirs.set(attemptID, dir);
    return dir;
  }

  async function resolveRetainedAttempt(changeID: string, originalAttemptID: string) {
    const [cur, orig] = [alias(runtimeAttempt, "current"), alias(runtimeAttempt, "original")];
    const [row] = await database.db
      .select({ id: cur.id, state: cur.state })
      .from(changeTable)
      .innerJoin(cur, eq(cur.id, changeTable.runtimeAttemptId))
      .innerJoin(orig, eq(orig.id, originalAttemptID))
      .where(
        and(
          eq(changeTable.id, changeID),
          inArray(changeTable.state, ["starting", "active"]),
          eq(cur.changeId, changeTable.id),
          eq(orig.changeId, changeTable.id),
          eq(cur.workspaceId, orig.workspaceId),
          isNotNull(cur.workspaceId),
          gt(cur.generation, orig.generation),
        ),
      )
      .limit(1);
    return row ?? null;
  }

  async function loadLiveMessages(
    attemptID: string,
    session: SessionRow & { sessionID: string },
    intents: TurnIntentRow[],
    includeNavigation: boolean,
  ) {
    const inputsFor = (sid: string) =>
      new Map(
        intents
          .filter((i) => i.sessionID === sid)
          .map((i) => [i.promptID, i.bootstrap ? null : i.text]),
      );
    try {
      const client = createAttemptOpenCodeClient(hub, attemptID);
      const dirPromise = includeNavigation
        ? resolveCheckoutDir(attemptID, client)
        : Promise.resolve(undefined);
      const opts = includeNavigation ? { checkoutDirectory: () => dirPromise } : undefined;
      const implSid =
        session.implementationSessionConfirmed &&
        session.implementationSessionID &&
        session.implementationSessionID !== session.sessionID
          ? session.implementationSessionID
          : null;
      const [primary, impl] = await Promise.all([
        listOpenCodeSessionMessages(client, session.sessionID, inputsFor(session.sessionID), opts),
        implSid
          ? listOpenCodeSessionMessages(client, implSid, inputsFor(implSid), opts ?? {}).catch(
              () => null,
            )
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

  async function resolveMessages(
    changeID: string,
    history: boolean,
    includeNavigation: boolean,
    attemptID: string,
    runtimeState: string,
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
    if (runtimeState === "ready") {
      const live = await loadLiveMessages(
        attemptID,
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

  function formatSessionView(
    session: SessionRow,
    turn: Awaited<ReturnType<typeof readTurnObservation>>,
    displayRuntimeState: string,
    activityAttemptID: string,
    computeWait: "compute-capacity" | null,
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
    const preparing = Boolean(
      turn &&
        turn.id !== session.activeTurnID &&
        (turn.state === "pending" || turn.state === "dispatching"),
    );
    const seen = new Set(resolved.messages.map((m) => m.id));
    const pendingAdmitted = admittedMessages.filter((m) => !seen.has(m.id));
    const state =
      preparing || turn?.state === "pending" || turn?.state === "dispatching"
        ? ("starting" as const)
        : session.state === "stopped"
          ? ("stopped" as const)
          : failed
            ? ("failed" as const)
            : session.state;
    return {
      computeWait,
      state,
      turn,
      runtimeState: displayRuntimeState,
      lastError:
        (failed ? (turn?.summary ?? session.lastError) : preparing ? null : session.lastError) ??
        null,
      commitSHA: session.headSHA,
      messages: navigationMessages(resolved.messages, includeNavigation),
      ...(pendingAdmitted.length ? { admittedMessages: pendingAdmitted } : {}),
      ...(resolved.todos.length ? { todos: resolved.todos } : {}),
      messagesAvailable: resolved.messagesAvailable,
      sessionAvailable: Boolean(
        session.implementationSessionID && session.implementationSessionConfirmed,
      ),
      runtimeConnected: hub.connected(activityAttemptID),
    };
  }

  const readIntents = (changeID: string) =>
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
      .where(and(eq(agentTurn.changeId, changeID), isNotNull(agentTurn.codingPromptId)))
      .orderBy(desc(agentTurn.codingIntentCreatedAt), desc(agentTurn.id))
      .limit(100);

  async function resolveDisplay(changeID: string, session: SessionRow) {
    const retained =
      session.sessionID && ["failed", "stopped"].includes(session.runtimeState)
        ? await resolveRetainedAttempt(changeID, session.runtimeAttemptID)
        : null;
    return {
      activityAttemptID: retained?.state === "ready" ? retained.id : session.runtimeAttemptID,
      activityRuntimeState: retained?.state === "ready" ? retained.state : session.runtimeState,
      displayRuntimeState: retained?.state ?? session.runtimeState,
    };
  }

  const readEmptySummary = async (changeID: string, turnID: string) =>
    (
      await database.db
        .select({ summary: agentTurn.emptyCommitSummary })
        .from(agentTurn)
        .where(
          and(
            eq(agentTurn.id, turnID),
            eq(agentTurn.changeId, changeID),
            isNotNull(agentTurn.emptyCommitSummary),
          ),
        )
    )[0]?.summary ?? null;

  const admittedFromIntents = (intents: readonly TurnIntentRow[]) =>
    intents
      .toReversed()
      .filter((i): i is TurnIntentRow & { text: string } => !i.bootstrap && i.text !== null)
      .map((i) => ({
        id: i.promptID,
        commandId: i.commandID,
        role: "user" as const,
        text: bounded(i.text, 8_000),
        at: i.at,
      }));

  const emptyView = (
    changeID: string,
    turn: Awaited<ReturnType<typeof readTurnObservation>>,
    admittedMessages: ReturnType<typeof admittedFromIntents>,
    computeWait: "compute-capacity" | null,
  ) => {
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
  };

  async function loadView(
    changeID: string,
    turnID?: string,
    history = true,
    includeNavigation = true,
  ) {
    const [[waiting], turn, intents, session] = await Promise.all([
      database.db
        .select({ reason: runtimeAttempt.computeWaitReason })
        .from(runtimeAttempt)
        .innerJoin(changeTable, eq(runtimeAttempt.id, changeTable.runtimeAttemptId))
        .where(eq(changeTable.id, changeID)),
      readTurnObservation(database, { changeID, ...(turnID ? { turnID } : {}) }),
      history ? readIntents(changeID) : Promise.resolve<TurnIntentRow[]>([]),
      readAgentRow(database, changeID),
    ]);
    const emptySummary =
      turn?.state === "completed" ? await readEmptySummary(changeID, turn.id) : null;
    if (turn && emptySummary) turn.summary = emptySummary;
    const computeWait =
      turn?.state === "pending" || turn?.state === "dispatching" ? (waiting?.reason ?? null) : null;
    const admittedMessages = admittedFromIntents(intents);
    if (!session) return emptyView(changeID, turn, admittedMessages, computeWait);
    const { activityAttemptID, activityRuntimeState, displayRuntimeState } = await resolveDisplay(
      changeID,
      session,
    );
    activity.bindActivity(
      changeID,
      session.sessionConfirmed && session.sessionID && activityRuntimeState === "ready"
        ? activityAttemptID
        : undefined,
    );
    const resolved = await resolveMessages(
      changeID,
      history,
      includeNavigation,
      activityAttemptID,
      activityRuntimeState,
      session,
      intents,
      turn,
    );
    return formatSessionView(
      session,
      turn,
      displayRuntimeState,
      activityAttemptID,
      computeWait,
      resolved,
      admittedMessages,
      includeNavigation,
    );
  }

  return {
    get(changeID: string, turnID?: string, history = true, includeNavigation = true) {
      if (turnID !== undefined) return loadView(changeID, turnID, history, includeNavigation);
      const key = `${changeID}:${history ? 1 : 0}`;
      let shared = inFlightViews.get(key);
      if (!shared) {
        shared = loadView(changeID, undefined, history, true).finally(() => {
          if (inFlightViews.get(key) === shared) inFlightViews.delete(key);
        });
        inFlightViews.set(key, shared);
      }
      return includeNavigation
        ? shared
        : shared.then((v) => ({ ...v, messages: navigationMessages(v.messages, false) }));
    },
  };
}

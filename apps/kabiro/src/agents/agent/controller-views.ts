import type { RuntimeHub } from "../../coding/runtime/api";
import { activeRuns } from "../active-runs";
import type { AgentTodoItem, AgentView } from "./contracts";
import {
  type AgentActivity,
  bounded,
  type Database,
  readTicketWorkspace,
  type TicketWorkspaceRow,
} from "./controller-types";
import {
  extractOpenCodeTodos,
  navigationMessages,
  type projectMessages,
  readOpenCodePageMessages,
} from "./message-projection";
import { createAttemptOpenCodeClient, readOpenCodeWorkspace } from "./opencode-adapter";
import { type createSessionArchives, listOpenCodeSessionMessages } from "./session-archive";
import { readTurnObservation } from "./turn-observation";

const MAX_CHECKOUT_DIRS = 256;
const COMMITTED_STATES = new Set(["verifying", "reviewing", "ready", "delivering", "delivered"]);

const emptyStateFor = (turn: ReturnType<typeof readTurnObservation>): AgentView["state"] =>
  turn?.state === "stopped"
    ? "stopped"
    : turn?.state === "failed"
      ? "failed"
      : turn
        ? "starting"
        : "idle";

const pendingAdmittedFor = (
  live: ReturnType<typeof activeRuns.byChange>,
  history: boolean,
  seen?: ReadonlySet<string>,
) =>
  history && live?.promptId && live.promptText && !seen?.has(live.promptId)
    ? [
        {
          id: live.promptId,
          commandId: live.commandId,
          role: "user" as const,
          text: bounded(live.promptText, 8_000),
          at: live.startedAt,
        },
      ]
    : [];

function deriveViewState(
  live: ReturnType<typeof activeRuns.byChange>,
  row: TicketWorkspaceRow,
  turn: ReturnType<typeof readTurnObservation>,
): AgentView["state"] {
  if (live) return live.attemptId && live.sessionId ? "working" : "starting";
  if (turn?.state === "stopped") return "stopped";
  if (turn?.state === "failed" || row.deliveryState === "failed") return "failed";
  if (row.headSHA && row.deliveryState && COMMITTED_STATES.has(row.deliveryState))
    return "committed";
  return row.sessionID ? "waiting" : "idle";
}

export function createAgentViews(deps: {
  database: Database;
  hub: RuntimeHub;
  archives: ReturnType<typeof createSessionArchives>;
  activity: AgentActivity;
}) {
  const { database, hub, archives, activity } = deps;
  const inFlightViews = new Map<string, Promise<Awaited<ReturnType<typeof loadView>>>>();
  const checkoutDirs = new Map<string, string>();

  async function resolveCheckoutDir(
    workspaceID: string,
    client: ReturnType<typeof createAttemptOpenCodeClient>,
  ) {
    const cached = checkoutDirs.get(workspaceID);
    if (cached !== undefined) {
      checkoutDirs.delete(workspaceID);
      checkoutDirs.set(workspaceID, cached);
      return cached;
    }
    const dir = await readOpenCodeWorkspace(client)
      .then((w) => w.checkoutDirectory)
      .catch(() => undefined);
    if (dir !== undefined) {
      if (checkoutDirs.size >= MAX_CHECKOUT_DIRS) {
        const oldest = checkoutDirs.keys().next().value;
        if (oldest !== undefined) checkoutDirs.delete(oldest);
      }
      checkoutDirs.set(workspaceID, dir);
    }
    return dir;
  }

  async function resolveMessages(
    ticketID: string,
    history: boolean,
    includeNavigation: boolean,
    row: TicketWorkspaceRow,
    liveInput: ReadonlyMap<string, string | null>,
  ) {
    const empty = {
      messages: [] as ReturnType<typeof projectMessages>,
      todos: [] as AgentTodoItem[],
      messagesAvailable: false,
    };
    if (!history || !row.sessionID || !row.workspaceID) return empty;
    if (row.workspaceState === "ready") {
      try {
        const client = createAttemptOpenCodeClient(hub, row.workspaceID);
        const dirPromise = includeNavigation
          ? resolveCheckoutDir(row.workspaceID, client)
          : Promise.resolve(undefined);
        const primary = await listOpenCodeSessionMessages(
          client,
          row.sessionID,
          liveInput,
          includeNavigation ? { checkoutDirectory: () => dirPromise } : undefined,
        );
        return {
          messages: primary.messages,
          todos: extractOpenCodeTodos(readOpenCodePageMessages(primary.page)),
          messagesAvailable: true,
        };
      } catch {}
    }
    const retained = await archives
      .retainedMessages({
        changeID: ticketID,
        runtimeAttemptID: row.workspaceID,
        sessionID: row.sessionID,
      })
      .catch(() => undefined);
    return retained ? { ...retained, todos: [] as AgentTodoItem[] } : empty;
  }

  async function loadView(
    ticketID: string,
    turnID?: string,
    history = true,
    includeNavigation = true,
  ) {
    const turn = readTurnObservation({ changeID: ticketID, ...(turnID && { turnID }) });
    const row = await readTicketWorkspace(database, ticketID);
    const live = activeRuns.byChange(ticketID);

    if (!row?.workspaceID) {
      activity.bindActivity(ticketID);
      const admittedMessages = pendingAdmittedFor(live, history);
      return {
        state: emptyStateFor(turn),
        turn,
        lastError: turn?.summary ?? row?.deliveryError ?? null,
        messages: [] as ReturnType<typeof projectMessages>,
        ...(admittedMessages.length && { admittedMessages }),
        messagesAvailable: true,
        sessionAvailable: false,
        runtimeConnected: false,
      };
    }

    activity.bindActivity(
      ticketID,
      row.sessionID && row.workspaceState === "ready" ? row.workspaceID : undefined,
    );
    const liveInput = new Map<string, string | null>(
      live?.promptId && live.sessionId === row.sessionID
        ? [[live.promptId, live.promptText ?? null]]
        : [],
    );
    const resolved = await resolveMessages(ticketID, history, includeNavigation, row, liveInput);
    const pendingAdmitted = pendingAdmittedFor(
      live,
      history,
      new Set(resolved.messages.map((m) => m.id)),
    );
    const state = deriveViewState(live, row, turn);
    const lastError =
      state === "starting" || state === "working"
        ? null
        : state === "failed"
          ? (turn?.summary ?? row.deliveryError ?? null)
          : (row.deliveryError ?? null);

    return {
      state,
      turn,
      runtimeState: row.workspaceState ?? undefined,
      lastError,
      commitSHA: row.headSHA,
      messages: navigationMessages(resolved.messages, includeNavigation),
      ...(pendingAdmitted.length && { admittedMessages: pendingAdmitted }),
      ...(resolved.todos.length && { todos: resolved.todos }),
      messagesAvailable: resolved.messagesAvailable,
      sessionAvailable: Boolean(row.sessionID && !row.sessionID.startsWith("ses_kabiro_review_")),
      runtimeConnected: hub.connected(row.workspaceID),
    };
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

import type { RuntimeHub } from "../../coding/runtime/api";
import { activeRuns } from "../active-runs";
import type { AgentTodoItem, AgentView } from "./contracts";
import {
  type AgentActivity,
  type AgentSessionArchives,
  bounded,
  type Database,
  type PromptRecord,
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
import { listOpenCodeSessionMessages } from "./session-archive";
import { readTurnObservation } from "./turn-observation";

type TurnObs = Awaited<ReturnType<typeof readTurnObservation>>;
type AdmittedUserMessage = {
  id: string;
  commandId: string;
  role: "user";
  text: string;
  at: number;
};

const toAdmittedMessages = (prompts: readonly PromptRecord[]): AdmittedUserMessage[] =>
  prompts
    .filter((p): p is PromptRecord & { text: string } => !p.bootstrap && p.text !== null)
    .map((p) => ({
      id: p.promptID,
      commandId: p.commandID,
      role: "user" as const,
      text: bounded(p.text, 8_000),
      at: p.at,
    }));

function deriveState(row: TicketWorkspaceRow, turn: TurnObs): AgentView["state"] {
  const live = activeRuns.byChange(row.changeID);
  if (live) return live.attemptId && live.sessionId ? "working" : "starting";
  if (turn?.state === "stopped") return "stopped";
  if (turn?.state === "failed" || row.deliveryState === "failed") return "failed";
  if (
    row.headSHA &&
    row.deliveryState &&
    ["verifying", "reviewing", "ready", "delivering", "delivered"].includes(row.deliveryState)
  )
    return "committed";
  return row.sessionID ? "waiting" : "idle";
}

function resolveLastError(state: AgentView["state"], turn: TurnObs, deliveryError: string | null) {
  if (state === "starting" || state === "working") return null;
  if (state === "failed") return turn?.summary ?? deliveryError ?? null;
  return deliveryError ?? null;
}

function emptyStateFor(turn: TurnObs): AgentView["state"] {
  if (turn?.state === "stopped") return "stopped";
  if (turn?.state === "failed") return "failed";
  return turn ? "starting" : "idle";
}

export function createAgentViews(deps: {
  database: Database;
  hub: RuntimeHub;
  archives: AgentSessionArchives;
  activity: AgentActivity;
  promptsFor(changeID: string): readonly PromptRecord[];
}) {
  const { database, hub, archives, activity, promptsFor } = deps;
  const inFlightViews = new Map<string, Promise<Awaited<ReturnType<typeof loadView>>>>();
  const checkoutDirs = new Map<string, string>();

  async function resolveCheckoutDir(
    workspaceID: string,
    client: ReturnType<typeof createAttemptOpenCodeClient>,
  ) {
    const cached = checkoutDirs.get(workspaceID);
    if (cached !== undefined) return cached;
    const dir = await readOpenCodeWorkspace(client)
      .then((w) => w.checkoutDirectory)
      .catch(() => undefined);
    if (dir !== undefined) checkoutDirs.set(workspaceID, dir);
    return dir;
  }

  async function resolveMessages(
    ticketID: string,
    history: boolean,
    includeNavigation: boolean,
    row: TicketWorkspaceRow,
    prompts: readonly PromptRecord[],
  ) {
    const empty = {
      messages: [] as ReturnType<typeof projectMessages>,
      todos: [] as AgentTodoItem[],
      messagesAvailable: false,
    };
    if (!history || !row.sessionID || !row.workspaceID) return empty;
    if (row.workspaceState === "ready") {
      try {
        const inputs = new Map(
          prompts
            .filter((p) => p.sessionID === row.sessionID)
            .map((p) => [p.promptID, p.bootstrap ? null : p.text]),
        );
        const client = createAttemptOpenCodeClient(hub, row.workspaceID);
        const dirPromise = includeNavigation
          ? resolveCheckoutDir(row.workspaceID, client)
          : Promise.resolve(undefined);
        const primary = await listOpenCodeSessionMessages(
          client,
          row.sessionID,
          inputs,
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
    const [turn, row] = await Promise.all([
      readTurnObservation(database, { changeID: ticketID, ...(turnID ? { turnID } : {}) }),
      readTicketWorkspace(database, ticketID),
    ]);
    const prompts = history ? promptsFor(ticketID) : [];
    const admittedMessages = toAdmittedMessages(prompts);

    if (!row?.workspaceID) {
      activity.bindActivity(ticketID);
      return {
        computeWait: null as string | null,
        state: emptyStateFor(turn),
        turn,
        lastError: turn?.summary ?? row?.deliveryError ?? null,
        messages: [] as ReturnType<typeof projectMessages>,
        ...(admittedMessages.length ? { admittedMessages } : {}),
        messagesAvailable: true,
        sessionAvailable: false,
        runtimeConnected: false,
      };
    }

    activity.bindActivity(
      ticketID,
      row.sessionID && row.workspaceState === "ready" ? row.workspaceID : undefined,
    );
    const resolved = await resolveMessages(ticketID, history, includeNavigation, row, prompts);
    const seen = new Set(resolved.messages.map((m) => m.id));
    const pendingAdmitted = admittedMessages.filter((m) => !seen.has(m.id));
    const state = deriveState(row, turn);

    return {
      computeWait: null as string | null,
      state,
      turn,
      runtimeState: row.workspaceState ?? undefined,
      lastError: resolveLastError(state, turn, row.deliveryError),
      commitSHA: row.headSHA,
      messages: navigationMessages(resolved.messages, includeNavigation),
      ...(pendingAdmitted.length ? { admittedMessages: pendingAdmitted } : {}),
      ...(resolved.todos.length ? { todos: resolved.todos } : {}),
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

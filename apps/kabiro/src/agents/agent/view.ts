import { and, eq } from "drizzle-orm";
import { project, ticket, workspace } from "#db/schema";
import type { RuntimeHub } from "../../coding/runtime/api";
import { CommandError } from "../../shared/command-error";
import { activeRuns } from "../active-runs";
import {
  type AgentMessage,
  type AgentTodoItem,
  type AgentView,
  sliceIncrementalMessages,
} from "./contracts";
import type { Database, RuntimeController } from "./controller";
import {
  bounded,
  extractOpenCodeTodos,
  navigationMessages,
  projectOpenCodeSession,
} from "./message-projection";
import type { createOpenCodeSessions } from "./opencode-adapter";
import type { createSessionArchives } from "./session-archive";
import { readTurnObservation } from "./turn-observation";
export type TicketWorkspaceRow = NonNullable<Awaited<ReturnType<typeof readTicketWorkspace>>>;
export const openCodePromptId = (id: string) => `msg_kabiro_${id.replaceAll("-", "")}`;
const reviewSessionPrefix = "ses_kabiro_review_";
export const openCodeReviewSessionId = (id: string) =>
  `${reviewSessionPrefix}${id.replaceAll("-", "")}`;
export const isReviewSessionId = (id: string) => id.startsWith(reviewSessionPrefix);

export async function readTicketWorkspace(
  database: Database,
  ticketID: string,
  runtime?: RuntimeController,
  options: { includeRuntimeState?: boolean } = {},
) {
  const [row] = await database.db
    .select({
      changeID: ticket.id,
      projectID: ticket.projectId,
      ticketTitle: ticket.title,
      branchName: ticket.branchName,
      baseSHA: ticket.baseSha,
      headSHA: ticket.headSha,
      mergeSha: ticket.mergeSha,
      deliveryApproval: ticket.deliveryApproval,
      codingStoppedAt: ticket.codingStoppedAt,
      codingAdmission: ticket.codingAdmission,
      humanControl: ticket.humanControl,
      deliveryError: ticket.deliveryError,
      trashedAt: ticket.trashedAt,
      repositoryURL: project.repositoryUrl,
      workspaceID: workspace.id,
      workspaceKind: workspace.kind,
      workspaceOwnerUserID: workspace.ownerUserId,
      workspaceBranch: workspace.branch,
      workspaceRevision: workspace.revision,
      workspaceAtespace: workspace.atespace,
      workspaceActorName: workspace.actorName,
      workspaceActorUID: workspace.actorUid,
      workspaceSpec: workspace.spec,
      workspaceCreatedAt: workspace.createdAt,
      workspaceUpdatedAt: workspace.updatedAt,
      sessionID: ticket.opencodeSessionId,
    })
    .from(ticket)
    .innerJoin(project, eq(project.id, ticket.projectId))
    .leftJoin(workspace, and(eq(workspace.ticketId, ticket.id), eq(workspace.kind, "ticket")))
    .where(eq(ticket.id, ticketID))
    .limit(1);
  if (!row) return null;
  let workspaceState: string | null = null;
  if (row.workspaceID && options.includeRuntimeState) {
    if (
      runtime?.observe &&
      row.workspaceKind &&
      row.workspaceBranch !== null &&
      row.workspaceRevision !== null &&
      row.workspaceAtespace !== null &&
      row.workspaceActorName !== null &&
      row.workspaceCreatedAt &&
      row.workspaceUpdatedAt
    ) {
      workspaceState =
        (
          await runtime.observe({
            id: row.workspaceID,
            projectID: row.projectID,
            ownerUserID: row.workspaceOwnerUserID,
            ticketID: row.changeID,
            kind: row.workspaceKind,
            branch: row.workspaceBranch,
            revision: row.workspaceRevision,
            atespace: row.workspaceAtespace,
            actorName: row.workspaceActorName,
            actorUID: row.workspaceActorUID,
            spec: row.workspaceSpec,
            createdAt: row.workspaceCreatedAt,
            updatedAt: row.workspaceUpdatedAt,
          })
        )?.state ?? "unknown";
    } else {
      workspaceState = (await runtime?.get?.(row.workspaceID))?.state ?? "unknown";
    }
  }
  return { ...row, workspaceState };
}

export async function requireActiveTicketWorkspace(
  database: Database,
  ticketID: string,
  runtime?: RuntimeController,
  options: { includeRuntimeState?: boolean } = {},
) {
  const row = await readTicketWorkspace(database, ticketID, runtime, options);
  if (!row) throw new CommandError("not-found", "Change not found");
  if (row.trashedAt || row.mergeSha || row.deliveryApproval)
    throw new CommandError("conflict", "Change is not active");
  return row;
}

function deriveViewState(
  live: ReturnType<typeof activeRuns.byChange>,
  row: TicketWorkspaceRow | null,
  turn: ReturnType<typeof readTurnObservation>,
): AgentView["state"] {
  if (!row?.workspaceID)
    return turn?.state === "stopped" || turn?.state === "failed"
      ? turn.state
      : turn
        ? "starting"
        : "idle";
  if (live) return live.attemptId && live.sessionId ? "working" : "starting";
  if (row.humanControl) return row.headSHA ? "committed" : row.sessionID ? "waiting" : "idle";
  if (turn?.state === "stopped" || row.codingStoppedAt) return "stopped";
  if (turn?.state === "failed" || row.deliveryError) return "failed";
  if (row.headSHA) return "committed";
  return row.sessionID ? "waiting" : "idle";
}

const pendingAdmitted = (
  live: ReturnType<typeof activeRuns.byChange>,
  history: boolean,
  seen?: ReadonlySet<string>,
) => {
  if (!history || !live) return [];
  return [
    ...(live.promptId && live.promptText
      ? [
          {
            id: live.promptId,
            commandId: live.commandId,
            text: live.promptText,
            at: live.startedAt,
          },
        ]
      : []),
    ...(live.pendingSteers ?? []),
  ]
    .filter((input) => !seen?.has(input.id))
    .map((input) => ({ ...input, role: "user" as const, text: bounded(input.text, 8_000) }));
};

const buildLiveInputMap = (
  live: ReturnType<typeof activeRuns.byChange>,
  sessionID: string | null | undefined,
): Map<string, string | null> => {
  const out = new Map<string, string | null>();
  if (!live || live.sessionId !== sessionID) return out;
  if (live.promptId) out.set(live.promptId, live.promptText ?? null);
  for (const s of live.pendingSteers ?? []) out.set(s.id, s.text);
  return out;
};

const viewError = (
  state: AgentView["state"],
  wsID: string | null | undefined,
  turn: ReturnType<typeof readTurnObservation>,
  row: TicketWorkspaceRow | null,
) =>
  state === "starting" || state === "working"
    ? null
    : !wsID || state === "failed"
      ? (turn?.summary ?? row?.deliveryError ?? null)
      : (row?.deliveryError ?? null);

export function createAgentView(
  database: Database,
  hub: RuntimeHub,
  runtime: RuntimeController,
  nativeSessions: ReturnType<typeof createOpenCodeSessions>,
  archives: ReturnType<typeof createSessionArchives>,
) {
  const checkoutDirs = new Map<string, string>();
  async function resolveCheckoutDir(workspaceID: string) {
    if (checkoutDirs.has(workspaceID)) return checkoutDirs.get(workspaceID);
    const dir = await nativeSessions
      .workspace(workspaceID)
      .then((w) => w.checkoutDirectory)
      .catch(() => undefined);
    if (dir !== undefined) {
      if (checkoutDirs.size >= 256) checkoutDirs.clear();
      checkoutDirs.set(workspaceID, dir);
    }
    return dir;
  }

  async function resolveMessages(
    ticketID: string,
    history: boolean,
    includeNav: boolean,
    row: TicketWorkspaceRow,
    liveInput: ReadonlyMap<string, string | null>,
    beforeCursor?: string,
    afterMessageId?: string,
  ) {
    const empty = {
      messages: [] as AgentMessage[],
      todos: [] as AgentTodoItem[],
      messagesAvailable: false,
      hasMoreMessages: false,
      olderCursor: undefined as string | undefined,
    };
    if (!history || !row.sessionID || !row.workspaceID) return empty;
    if (row.workspaceState === "ready") {
      try {
        const wsID = row.workspaceID;
        const sessionID = row.sessionID;
        const [page, checkoutDirectory] = await Promise.all([
          nativeSessions.messages(wsID, sessionID, beforeCursor, afterMessageId),
          includeNav ? resolveCheckoutDir(wsID) : undefined,
        ]);
        return {
          messages: projectOpenCodeSession(page, { admittedInputs: liveInput, checkoutDirectory })
            .messages,
          todos: extractOpenCodeTodos(page),
          messagesAvailable: true,
          hasMoreMessages: Boolean(page.cursor?.next),
          olderCursor: page.cursor?.next ?? undefined,
        };
      } catch (cause) {
        if (beforeCursor) throw cause;
      }
    }
    const retained = await archives
      .retainedMessages({
        changeID: ticketID,
        runtimeAttemptID: row.workspaceID,
        sessionID: row.sessionID,
      })
      .catch(() => undefined);
    if (beforeCursor)
      throw new CommandError("unavailable", "Wake the workspace to load older messages.");
    return retained ? { ...empty, ...retained, todos: [] as AgentTodoItem[] } : empty;
  }

  async function loadView(
    ticketID: string,
    turnID?: string,
    history = true,
    includeNav = true,
    afterMessageId?: string,
    beforeCursor?: string,
  ) {
    const [turn, row, live] = [
      readTurnObservation({ changeID: ticketID, ...(turnID && { turnID }) }),
      await readTicketWorkspace(database, ticketID, runtime, { includeRuntimeState: true }),
      activeRuns.byChange(ticketID),
    ];
    const wsID = row?.workspaceID;
    const liveInput = buildLiveInputMap(live, row?.sessionID);
    const resolved = wsID
      ? await resolveMessages(
          ticketID,
          history,
          includeNav,
          row,
          liveInput,
          beforeCursor,
          afterMessageId,
        )
      : {
          messages: [] as AgentMessage[],
          todos: [] as AgentTodoItem[],
          messagesAvailable: true,
          hasMoreMessages: false,
          olderCursor: undefined,
        };
    const admittedMessages = pendingAdmitted(
      live,
      history,
      wsID ? new Set(resolved.messages.map((m) => m.id)) : undefined,
    );
    const state = deriveViewState(live, row, turn);
    const sessionAvailable = Boolean(wsID && row.sessionID && !isReviewSessionId(row.sessionID));
    const runtimeConnected = wsID ? hub.connected(wsID) : false;
    const fullMessages = wsID
      ? navigationMessages(resolved.messages, includeNav)
      : resolved.messages;
    const sliced = sliceIncrementalMessages(fullMessages, afterMessageId);
    return {
      state,
      turn,
      ...(wsID && { runtimeState: row.workspaceState ?? undefined, commitSHA: row.headSHA }),
      lastError: viewError(state, wsID, turn, row),
      messages: sliced.messages,
      hasMoreMessages: resolved.hasMoreMessages,
      olderCursor: resolved.olderCursor,
      ...(sliced.incremental
        ? { incremental: true as const, afterMessageId: sliced.afterMessageId }
        : {}),
      ...(admittedMessages.length && { admittedMessages }),
      ...(resolved.todos.length && { todos: resolved.todos }),
      messagesAvailable: resolved.messagesAvailable,
      sessionAvailable,
      runtimeConnected,
      ...(row?.humanControl ? { humanControl: row.humanControl } : {}),
      canRewind: Boolean(
        sessionAvailable &&
          runtimeConnected &&
          row?.workspaceState === "ready" &&
          !live &&
          resolved.messages.some((m) => m.role === "user"),
      ),
    };
  }

  return loadView;
}

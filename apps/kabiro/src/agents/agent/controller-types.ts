import { and, eq, sql as expression } from "drizzle-orm";
import type { createDatabase, DbExecutor } from "#db/client";
import { type TicketDeliveryState, ticket, type WorkspaceState, workspace } from "#db/schema";
import type { TurnObservation } from "#domain/conversation";
import type { createRuntimeController } from "../../coding/runtime/api";
import type { RuntimeAttemptView } from "../../coding/runtime/contracts";
import type { createRecordedOpenCodeUsage } from "../../platform/usage/api";
import {
  CommandError,
  plainErrorMessage,
  plainFailureMessage,
  unreachableMessage,
} from "../../shared/command-error";
import type { ActiveRun } from "../active-runs";
import type { createBuildBrowserController } from "./browser-controller";
import {
  connectOpenCodeBrowser,
  connectOpenCodeSources,
  type createOpenCodeClient,
  syncOpenCodeInputGuidance,
} from "./opencode-adapter";
import type { createSessionArchives } from "./session-archive";

export type Database = ReturnType<typeof createDatabase>;
export type RuntimeController = {
  startPersisted(changeID: string, userID: string): Promise<RuntimeAttemptView | null>;
  get?(attemptID: string): Promise<RuntimeAttemptView | null>;
  processAction?: ReturnType<typeof createRuntimeController>["processAction"];
};
export type TurnMcpBinding = {
  admitMcpIn?: (
    database: Database,
    tx: DbExecutor,
    turnId: string,
    projectId: string,
    userId: string,
    role: "planning" | "build",
    personal: boolean,
  ) => Promise<unknown>;
};
export type BuildIntent = {
  turnID: string;
  changeID: string;
  sessionID: string;
  promptID: string;
  bootstrap: boolean;
  title: string;
  criteria: number;
  text: string;
  userText: string | null;
  skillManifest: { digest: string; files: Array<{ path: string; body: string }> };
  skills: Array<{ id: string }>;
  isReview: boolean;
};
export type PreparedRun = { run: ActiveRun; intent: BuildIntent };
export type PromptRecord = {
  commandID: string;
  sessionID: string;
  promptID: string;
  bootstrap: boolean;
  text: string | null;
  at: number;
};
export type TicketWorkspaceRow = {
  changeID: string;
  projectID: string;
  ticketTitle: string;
  branchName: string | null;
  baseSHA: string | null;
  headSHA: string | null;
  deliveryState: TicketDeliveryState | null;
  deliveryError: string | null;
  trashedAt: Date | null;
  workspaceID: string | null;
  workspaceState: WorkspaceState | null;
  declaredApps: string[];
  sessionID: string | null;
};
export type AgentBrowser = ReturnType<typeof createBuildBrowserController>;
export type AgentUsageJournal = ReturnType<typeof createRecordedOpenCodeUsage>;
export type AgentSessionArchives = ReturnType<typeof createSessionArchives>;
export type AgentCandidates = {
  commitRun(run: ActiveRun, workspaceID: string): Promise<{ committed: boolean; summary?: string }>;
  onCommitted(listener: (changeID: string) => void): () => void;
};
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

export async function readTicketWorkspace(
  database: Database,
  ticketID: string,
  db: DbExecutor = database.db,
): Promise<TicketWorkspaceRow | null> {
  const [row] = await db
    .select({
      changeID: ticket.id,
      projectID: ticket.projectId,
      ticketTitle: ticket.title,
      branchName: ticket.branchName,
      baseSHA: ticket.baseSha,
      headSHA: ticket.headSha,
      deliveryState: ticket.deliveryState,
      deliveryError: ticket.deliveryError,
      trashedAt: ticket.trashedAt,
      workspaceID: workspace.id,
      workspaceState: workspace.state,
      declaredApps: expression<string[]>`COALESCE(${workspace.declaredApps},'[]'::jsonb)`,
      sessionID: ticket.opencodeSessionId,
    })
    .from(ticket)
    .leftJoin(workspace, and(eq(workspace.ticketId, ticket.id), eq(workspace.kind, "ticket")))
    .where(eq(ticket.id, ticketID))
    .limit(1);
  return row ?? null;
}

export async function requireActiveTicketWorkspace(database: Database, ticketID: string) {
  const row = await readTicketWorkspace(database, ticketID);
  if (!row) throw new CommandError("not-found", "Change not found");
  if (row.trashedAt || row.deliveryState === "delivered" || row.deliveryState === "delivering")
    throw new CommandError("conflict", "Change is not active");
  return row;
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
  intent: BuildIntent;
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
  const fallback = "The agent stopped unexpectedly. Your work is safe. Retry to continue.";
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
            : fallback
        : typeof value === "string"
          ? value
          : fallback;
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

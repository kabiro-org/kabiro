import { and, eq, inArray, sql as query } from "drizzle-orm";
import type { createDatabase, DbExecutor } from "#db/client";
import { notifyAgentActivity, notifyChangeById } from "#db/invalidation";
import { project, type TicketDeliveryState, ticket, verification, workspace } from "#db/schema";
import { ticketWorkspaceIdentity } from "#domain/digests";
import type { CodingReasoning } from "#domain/models";
import { candidateReviewPermissions, candidateReviewResultInput } from "#domain/review";
import { nativeLifecycleWindowMS, substrateRepositoryCloneURL } from "#domain/runtime";
import {
  type createRuntimeController,
  NO_CHANGES_TO_COMMIT,
  prepareAndPushChangeCommit,
  type RuntimeHub,
  RuntimeParentOperationError,
  readWorkspaceGitStatus,
} from "../../coding/runtime/api";
import type { RuntimeAttempt } from "../../coding/runtime/contracts";
import { reportFailure } from "../../platform/server/failure-log";
import { createRecordedOpenCodeUsage } from "../../platform/usage/api";
import { CommandError } from "../../shared/command-error";
import { type ActiveRun, activeRuns } from "../active-runs";
import {
  createDefaultModelConnections,
  type createModelConnections,
  createModelSettingsController,
} from "../models/api";
import type { createBuildBrowserController } from "./browser-controller";
import type { AgentMessage, AgentTodoItem, AgentView } from "./contracts";
import {
  bounded,
  extractOpenCodeTodos,
  navigationMessages,
  readableError,
  readOpenCodePageMessages,
} from "./message-projection";
import {
  awaitOpenCodeModel,
  connectOpenCodeBrowser,
  createActivityWake,
  createAttemptOpenCodeClient,
  createOpenCodeEvents,
  isOpenCodeObservationTransportError,
  observeOpenCodeWork,
  readOpenCodeInputMessages,
  readOpenCodeWorkspace,
  subscribeDebouncedOpenCodeEvents,
} from "./opencode-adapter";
import {
  type BuildRunInput,
  prepareBuildRun,
  prepareBuildRunIn,
  prepareReviewRun,
} from "./prepare-run";
import { createSessionArchives, listOpenCodeSessionMessages } from "./session-archive";
import { createChangeAgentStop, waitForBuildSandbox } from "./stop";
import { buildTurnObservation, changeOutcomeScope, readTurnObservation } from "./turn-observation";

export type Database = ReturnType<typeof createDatabase>;
export type RuntimeController = {
  startPersisted(changeID: string, userID: string): Promise<RuntimeAttempt | null>;
  get?(attemptID: string): Promise<RuntimeAttempt | null>;
  processAction?: ReturnType<typeof createRuntimeController>["processAction"];
};
export type BuildIntent = {
  sessionID: string;
  promptID: string;
  bootstrap: boolean;
  title: string;
  text: string;
  userText: string | null;
  skillManifest: { digest: string; files: Array<{ path: string; body: string }> };
  skills: Array<{ id: string }>;
  isReview: boolean;
};
export type PreparedRun = { run: ActiveRun; intent: BuildIntent };
type TicketWorkspaceRow = NonNullable<Awaited<ReturnType<typeof readTicketWorkspace>>>;
type MonitorResult =
  { state: "succeeded" } | { state: "failed"; error: unknown } | { state: "stopped" };

const COMMITTED_STATES = new Set(["verifying", "reviewing", "ready", "delivering", "delivered"]);

async function readTicketWorkspace(database: Database, ticketID: string, includeSpec = false) {
  const [row] = await database.db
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
      repositoryURL: project.repositoryUrl,
      workspaceID: workspace.id,
      workspaceActorUID: workspace.actorUid,
      workspaceState: workspace.state,
      workspaceSpec: includeSpec ? workspace.spec : query<typeof workspace.$inferSelect.spec>`NULL`,
      declaredApps: query<string[]>`COALESCE(${workspace.declaredApps},'[]'::jsonb)`,
      sessionID: ticket.opencodeSessionId,
    })
    .from(ticket)
    .innerJoin(project, eq(project.id, ticket.projectId))
    .leftJoin(workspace, and(eq(workspace.ticketId, ticket.id), eq(workspace.kind, "ticket")))
    .where(eq(ticket.id, ticketID))
    .limit(1);
  return row ?? null;
}

async function requireActiveTicketWorkspace(database: Database, ticketID: string) {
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
  if (turn?.state === "stopped") return "stopped";
  if (turn?.state === "failed" || row.deliveryState === "failed") return "failed";
  if (row.headSHA && row.deliveryState && COMMITTED_STATES.has(row.deliveryState))
    return "committed";
  return row.sessionID ? "waiting" : "idle";
}

const pendingAdmitted = (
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

const sessionPermissions = (run: ActiveRun, isReview: boolean) => [
  ...(isReview
    ? candidateReviewPermissions
    : [
        { action: "*", resource: "*", effect: "allow" as const },
        { action: "skill", resource: "*", effect: "deny" as const },
        ...run.skillRevisionIds.map((id) => ({
          action: "skill",
          resource: `kabiro-${id}`,
          effect: "allow" as const,
        })),
      ]),
  { action: "question", resource: "*", effect: "deny" as const },
];

const startInput = (codingReasoning?: CodingReasoning, text?: string): BuildRunInput => ({
  kind: "change-start",
  ...(codingReasoning && { codingReasoning }),
  ...(text?.trim() && { text: text.trim() }),
});

const setReviewState = (
  tx: DbExecutor,
  reviewID: string,
  reviewState: "running" | "passed" | "changes-requested" | "incomplete",
  from: ("pending" | "running")[] = ["pending", "running"],
) =>
  tx
    .update(verification)
    .set({ reviewState, updatedAt: query`now()` })
    .where(and(eq(verification.reviewId, reviewID), inArray(verification.reviewState, from)));

const setTicketState = async (
  tx: DbExecutor,
  ticketID: string,
  deliveryState: TicketDeliveryState | null,
  deliveryError: string | null,
  opencodeSessionId?: string,
) => {
  await tx
    .update(ticket)
    .set({
      deliveryState,
      deliveryError,
      ...(opencodeSessionId && { opencodeSessionId }),
      updatedAt: query`now()`,
    })
    .where(eq(ticket.id, ticketID));
  await notifyChangeById(tx, ticketID);
};

export function createAgentController(
  database: Database,
  hub: RuntimeHub,
  runtime: RuntimeController,
  browser?: ReturnType<typeof createBuildBrowserController>,
  models?: {
    settings?: ReturnType<typeof createModelSettingsController>;
    connections?: ReturnType<typeof createModelConnections>;
    allowedOrigins?: readonly string[];
    events?: ReturnType<typeof createOpenCodeEvents>;
  },
) {
  const observation = new AbortController();
  const clientFor = (id: string) => createAttemptOpenCodeClient(hub, id);
  const ownsEvents = !models?.events;
  const nativeEvents = models?.events ?? createOpenCodeEvents(clientFor);
  const background = new Set<Promise<void>>();
  const checkoutDirs = new Map<string, string>();
  const installedSkills = new Map<string, string>();
  const liveMessagesCache = new Map<
    string,
    {
      at: number;
      promise: Promise<{
        messages: AgentMessage[];
        todos: AgentTodoItem[];
        messagesAvailable: boolean;
      }>;
    }
  >();
  const committedListeners = new Set<(changeID: string) => void>();
  const pendingIntents = new Map<string, BuildIntent>();
  const usageJournal = createRecordedOpenCodeUsage(database);
  const archives = createSessionArchives(database, clientFor);
  const modelSettings = models?.settings ?? createModelSettingsController(database);
  const modelConnections =
    models?.connections ??
    createDefaultModelConnections(database, {
      ...(models?.allowedOrigins && { allowedOrigins: models.allowedOrigins }),
    });
  const stop = createChangeAgentStop(database, hub);
  let closed = false;

  const buildOpts = {
    model: (sql: DbExecutor, ctx: { projectID: string; userID: string; personal?: boolean }) =>
      modelSettings.resolve("build", sql, ctx),
    resolveConnection: (sql: DbExecutor) => modelConnections.reference("build", sql),
  };

  const invalidateLiveMessages = (workspaceID?: string) => {
    if (!workspaceID) return void liveMessagesCache.clear();
    const prefix = `${workspaceID}:`;
    for (const k of liveMessagesCache.keys()) if (k.startsWith(prefix)) liveMessagesCache.delete(k);
  };
  const notifyActivity = (changeID?: string, workspaceID?: string) => {
    if (changeID && !closed) {
      invalidateLiveMessages(workspaceID);
      void notifyChangeById(database.db, changeID).catch(() => {});
    }
  };
  const trackBg = (work: Promise<void>, changeID?: string) => {
    background.add(work);
    void work.catch(reportFailure("Background agent work")).finally(() => {
      background.delete(work);
      if (changeID) notifyActivity(changeID);
    });
  };

  async function resolveCheckoutDir(workspaceID: string, client: ReturnType<typeof clientFor>) {
    if (checkoutDirs.has(workspaceID)) return checkoutDirs.get(workspaceID);
    const dir = await readOpenCodeWorkspace(client)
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
  ) {
    const empty = {
      messages: [] as AgentMessage[],
      todos: [] as AgentTodoItem[],
      messagesAvailable: false,
    };
    if (!history || !row.sessionID || !row.workspaceID) return empty;
    if (row.workspaceState === "ready") {
      try {
        const wsID = row.workspaceID;
        const sessionID = row.sessionID;
        const promptKey = [...liveInput.keys()].join(",");
        const cacheKey = `${wsID}:${sessionID}:${includeNav ? "1" : "0"}:${promptKey}`;
        const hit = liveMessagesCache.get(cacheKey);
        const now = Date.now();
        if (hit && now - hit.at < 600) return await hit.promise;
        const promise = (async () => {
          const client = clientFor(wsID);
          const dir = includeNav ? resolveCheckoutDir(wsID, client) : Promise.resolve(undefined);
          const primary = await listOpenCodeSessionMessages(
            client,
            sessionID,
            liveInput,
            includeNav ? { checkoutDirectory: () => dir } : undefined,
          );
          return {
            messages: primary.messages,
            todos: extractOpenCodeTodos(readOpenCodePageMessages(primary.page)),
            messagesAvailable: true,
          };
        })().catch((cause) => {
          if (liveMessagesCache.get(cacheKey)?.promise === promise)
            liveMessagesCache.delete(cacheKey);
          throw cause;
        });
        if (liveMessagesCache.size >= 128) liveMessagesCache.clear();
        liveMessagesCache.set(cacheKey, { at: now, promise });
        return await promise;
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

  async function loadView(ticketID: string, turnID?: string, history = true, includeNav = true) {
    const [turn, row, live] = [
      readTurnObservation({ changeID: ticketID, ...(turnID && { turnID }) }),
      await readTicketWorkspace(database, ticketID),
      activeRuns.byChange(ticketID),
    ];
    const wsID = row?.workspaceID;
    const liveInput = new Map<string, string | null>(
      live?.promptId && live.sessionId === row?.sessionID
        ? [[live.promptId, live.promptText ?? null]]
        : [],
    );
    const resolved = wsID
      ? await resolveMessages(ticketID, history, includeNav, row, liveInput)
      : {
          messages: [] as AgentMessage[],
          todos: [] as AgentTodoItem[],
          messagesAvailable: true,
        };
    const admittedMessages = pendingAdmitted(
      live,
      history,
      wsID ? new Set(resolved.messages.map((m) => m.id)) : undefined,
    );
    const state = deriveViewState(live, row, turn);
    return {
      state,
      turn,
      ...(wsID && { runtimeState: row.workspaceState ?? undefined, commitSHA: row.headSHA }),
      lastError: viewError(state, wsID, turn, row),
      messages: wsID ? navigationMessages(resolved.messages, includeNav) : resolved.messages,
      ...(admittedMessages.length && { admittedMessages }),
      ...(resolved.todos.length && { todos: resolved.todos }),
      messagesAvailable: resolved.messagesAvailable,
      sessionAvailable: Boolean(
        wsID && row.sessionID && !row.sessionID.startsWith("ses_kabiro_review_"),
      ),
      runtimeConnected: wsID ? hub.connected(wsID) : false,
    };
  }

  async function pollOnce(
    intent: BuildIntent,
    client: ReturnType<typeof clientFor>,
    signal: AbortSignal,
  ): Promise<MonitorResult | "continue" | "running" | "inactive"> {
    const work = await observeOpenCodeWork(client, intent.sessionID);
    const orphaned = !work.sessionsRunning && !work.unknownShell && work.shells.length > 0;
    if (work.running && !orphaned) return "running";
    const messages = await readOpenCodeInputMessages(
      client,
      intent.sessionID,
      intent.promptID,
      AbortSignal.any([signal, AbortSignal.timeout(5_000)]),
    );
    const outcome = classifyAgentTurn(messages.data, intent.promptID, false);
    if (!work.running) {
      if (closed || signal.aborted) return { state: "stopped" };
      if (outcome.state === "failed") return { state: "failed", error: outcome.error };
      return outcome.state === "succeeded" ? { state: "succeeded" } : "inactive";
    }
    if (outcome.state === "pending") return "running";
    await Promise.all(
      work.shells.map((s) =>
        client.shell.remove(
          { id: s.id, location: work.location },
          { signal: AbortSignal.timeout(5_000) },
        ),
      ),
    );
    return "continue";
  }

  async function checkWorkspaceReady(run: ActiveRun, workspaceID: string, lastObservedAt: number) {
    const row = await readTicketWorkspace(database, run.changeId as string);
    if (row?.workspaceID !== workspaceID) return "stop" as const;
    if (row.workspaceState === "failed" || row.workspaceState === "stopped")
      throw new Error("The Ticket Workspace stopped during implementation");
    if (performance.now() - lastObservedAt >= nativeLifecycleWindowMS)
      throw new Error(
        "OpenCode execution could not be observed within the recovery window. Send a new message to retry.",
      );
    return hub.connected(workspaceID) && row.workspaceState === "ready"
      ? ("ready" as const)
      : ("wait" as const);
  }

  async function observeTick(
    run: ActiveRun,
    intent: BuildIntent,
    client: ReturnType<typeof clientFor>,
    workspaceID: string,
    signal: AbortSignal,
    state: { lastObservedAt: number; inactive: number },
  ): Promise<MonitorResult | "continue" | "sleep"> {
    try {
      const step = await pollOnce(intent, client, signal);
      state.lastObservedAt = performance.now();
      if (step === "continue" || typeof step === "object") return step;
      state.inactive = step === "running" ? 0 : state.inactive + 1;
      if (state.inactive >= 2)
        throw new Error(
          "OpenCode has no active execution or terminal outcome for the recorded input; recovery requires an explicit decision",
        );
      return "sleep";
    } catch (cause) {
      if (signal.aborted || activeRuns.get(run.id) !== run) return { state: "stopped" };
      const transient =
        isOpenCodeObservationTransportError(cause) ||
        !hub.connected(workspaceID) ||
        (cause instanceof Error && cause.message.includes("timed out"));
      if (!transient) throw cause;
      return "sleep";
    }
  }

  async function observeRun(
    run: ActiveRun,
    intent: BuildIntent,
    client: ReturnType<typeof clientFor>,
    workspaceID: string,
    signal: AbortSignal,
  ): Promise<MonitorResult> {
    const wake = createActivityWake(signal);
    const ticketID = run.changeId ?? undefined;
    const subscription = subscribeDebouncedOpenCodeEvents(nativeEvents, workspaceID, {
      debounceMs: 750,
      wake,
      active: () => Boolean(ticketID) && !closed,
      onNotify: () => {
        invalidateLiveMessages(workspaceID);
        if (ticketID)
          void notifyAgentActivity(database.db, run.projectId, ticketID).catch(() => {});
      },
    });
    const state = { lastObservedAt: performance.now(), inactive: 0 };
    try {
      while (!closed && !signal.aborted && activeRuns.get(run.id) === run) {
        const rev = wake.revision();
        const ready = await checkWorkspaceReady(run, workspaceID, state.lastObservedAt);
        if (ready !== "ready") {
          if (ready === "stop") return { state: "stopped" };
          await Bun.sleep(1_000);
          continue;
        }
        const next = await observeTick(run, intent, client, workspaceID, signal, state);
        if (next === "continue") continue;
        if (next !== "sleep") return next;
        await (state.inactive ? Bun.sleep(1_000) : wake.wait(rev, 10_000));
        if (!state.inactive && !closed && !signal.aborted) await Bun.sleep(250);
      }
      return { state: "stopped" };
    } finally {
      subscription.dispose();
      wake.dispose();
    }
  }

  async function handleCommitFailure(ticketID: string, headSHA: string | null, cause: unknown) {
    const noChanges =
      cause instanceof RuntimeParentOperationError &&
      cause.action === "git-prepare-commit" &&
      cause.message === NO_CHANGES_TO_COMMIT;
    const detail = noChanges
      ? `This turn changed no files, so there is nothing new to submit.${headSHA ? " The earlier submission is unchanged." : ""}`
      : bounded(readableError(cause), 2_000);
    await setTicketState(
      database.db,
      ticketID,
      noChanges ? (headSHA ? "verifying" : null) : "failed",
      detail,
    );
    if (!noChanges) throw cause;
    return { committed: false, summary: detail };
  }

  async function commitRun(
    run: ActiveRun,
    workspaceID: string,
  ): Promise<{ committed: boolean; summary?: string }> {
    if (closed || !run.changeId) return { committed: false };
    const ticketID = run.changeId;
    const row = await readTicketWorkspace(database, ticketID, true);
    if (!row || row.workspaceID !== workspaceID || !row.branchName || !row.baseSHA)
      return { committed: false };
    const expectedParentSHA = row.headSHA ?? row.baseSHA;
    try {
      const commitSHA = await prepareAndPushChangeCommit(
        (attemptID, op) => hub.parentOperation(attemptID, op),
        {
          attemptID: workspaceID,
          operationId: run.id,
          prepareAction: "git-prepare-commit",
          expectedPrepareSha: expectedParentSHA,
          mergeParentSha: "",
          commitMessage: row.ticketTitle,
          authorName: "Kabiro",
          authorEmail: "kabiro@localhost",
          branch: row.branchName,
          repositoryURL: substrateRepositoryCloneURL(row.repositoryURL, row.workspaceSpec),
          binding: row.workspaceSpec,
        },
      );
      const [committed] = await database.db
        .update(ticket)
        .set({
          headSha: commitSHA,
          deliveryState: "verifying",
          deliveryError: null,
          updatedAt: query`now()`,
        })
        .where(
          and(
            eq(ticket.id, ticketID),
            query`COALESCE(${ticket.headSha}, ${ticket.baseSha}) = ${expectedParentSHA}`,
          ),
        )
        .returning({ id: ticket.id });
      if (!committed) return { committed: false };
      await notifyChangeById(database.db, ticketID);
      for (const listener of committedListeners) listener(ticketID);
      return { committed: true };
    } catch (cause) {
      return handleCommitFailure(ticketID, row.headSHA, cause);
    }
  }

  async function prepareReviewApps(
    workspaceID: string,
    current: TicketWorkspaceRow,
    candidate: string,
    signal: AbortSignal,
  ) {
    const apps = current.declaredApps;
    const advertised = hub.appChannels(workspaceID);
    if (apps.length !== advertised.length || apps.some((a) => !advertised.includes(a)))
      throw new CommandError("unavailable", "Review declared Apps are not connected");
    if (!apps.length) return;
    if (!runtime.processAction)
      throw new CommandError("unavailable", "Review App preparation is not configured");
    if (!current.branchName)
      throw new CommandError("conflict", "Review App needs an active branch");
    const checkout = await readWorkspaceGitStatus(hub, workspaceID, current.branchName);
    if (
      checkout.head !== candidate ||
      checkout.branch !== current.branchName ||
      checkout.files.length
    )
      throw new CommandError("conflict", "Review App needs the clean submitted candidate");
    const actionSignal = AbortSignal.any([signal, AbortSignal.timeout(nativeLifecycleWindowMS)]);
    await Promise.all(
      apps.map((app) =>
        runtime.processAction?.(workspaceID, app, "restart", {
          waitForReady: true,
          signal: actionSignal,
        }),
      ),
    );
  }

  async function settleReviewSuccess(run: ActiveRun, signal: AbortSignal) {
    await browser?.finishTurnRecording(run.id, signal);
    if (!run.reviewId) return "Review completed.";
    const [row] = await database.db
      .select({ result: verification.reviewResult })
      .from(verification)
      .where(eq(verification.reviewId, run.reviewId))
      .limit(1);
    const parsed = candidateReviewResultInput.safeParse(row?.result);
    const result = parsed.success ? parsed.data : null;
    const nextState = result?.verdict ?? "incomplete";
    const nextDelivery: TicketDeliveryState =
      nextState === "passed" ||
      (nextState === "incomplete" && !result?.findings.some((f) => f.severity === "blocking"))
        ? "ready"
        : "reviewing";
    await database.db.transaction(async (tx) => {
      await setReviewState(tx, run.reviewId as string, nextState);
      if (run.changeId) await setTicketState(tx, run.changeId, nextDelivery, null);
    });
    return bounded(
      result?.summary ??
        "Independent review ended without an accepted report. This candidate remains unverified.",
      2_000,
    );
  }

  async function failRun(run: ActiveRun, ticketID: string, isReview: boolean, cause: unknown) {
    if (closed || activeRuns.get(run.id) !== run) return;
    const summary = bounded(readableError(cause), 2_000);
    await database.db.transaction(async (tx) => {
      if (isReview && run.reviewId) await setReviewState(tx, run.reviewId, "incomplete");
      await setTicketState(tx, ticketID, "failed", summary);
    });
    activeRuns.finish(run.id, {
      scope: changeOutcomeScope(ticketID),
      observation: buildTurnObservation(run, "failed", summary),
    });
  }

  async function ensureTicketSession(
    client: ReturnType<typeof clientFor>,
    run: ActiveRun,
    intent: BuildIntent,
    location: { directory: string },
    signal: AbortSignal,
  ) {
    const permissions = sessionPermissions(run, intent.isReview);
    const exists =
      !intent.bootstrap &&
      (await client.session.update({ sessionID: intent.sessionID, permissions }, { signal }).then(
        () => true,
        () => false,
      ));
    if (exists) return false;
    await client.session.create({
      id: intent.sessionID,
      title: intent.title,
      location,
      model: { providerID: "kabiro", id: run.modelId },
      permissions,
    });
    return true;
  }

  async function dispatchPrompt(
    run: ActiveRun,
    intent: BuildIntent,
    workspaceID: string,
    current: TicketWorkspaceRow,
    signal: AbortSignal,
  ) {
    const client = clientFor(workspaceID);
    const [{ location }] = await Promise.all([
      awaitOpenCodeModel(
        client,
        run.modelId,
        signal,
        () => !closed && !signal.aborted && activeRuns.get(run.id) === run,
      ),
      !intent.isReview &&
      intent.skillManifest.files.length &&
      (!current.workspaceActorUID ||
        installedSkills.get(current.workspaceActorUID) !== intent.skillManifest.digest)
        ? hub
            .parentOperation(workspaceID, {
              operationId: `${workspaceID}-skills-${intent.skillManifest.digest}`,
              action: "skills-install",
              data: JSON.stringify(intent.skillManifest),
            })
            .then(() => {
              if (!current.workspaceActorUID) return;
              if (installedSkills.size >= 256) installedSkills.clear();
              installedSkills.set(current.workspaceActorUID, intent.skillManifest.digest);
            })
        : Promise.resolve(),
    ]);
    if (intent.isReview && run.commitSha) {
      await prepareReviewApps(workspaceID, current, run.commitSha, signal);
      if (run.reviewId) await setReviewState(database.db, run.reviewId, "running", ["pending"]);
    }
    const created = await ensureTicketSession(client, run, intent, location, signal);
    await Promise.all([
      ...(intent.isReview
        ? [
            client.session.instructions.entry.put({
              sessionID: intent.sessionID,
              key: "kabiro-review-policy",
              value: intent.text,
            }),
          ]
        : []),
      browser
        ?.prepare(run.id)
        .then((g) => connectOpenCodeBrowser(client, g.runtimeEndpoint, g.runtimeBearer)),
      ...(created
        ? [client.session.switchAgent({ sessionID: intent.sessionID, agent: "build" })]
        : []),
      usageJournal
        .preparePersonal({
          operationID: `turn:${run.id}`,
          projectID: run.projectId,
          userID: run.userId,
          purpose: "coding",
          modelID: run.modelId,
          ...(run.modelConnection && { modelConnection: run.modelConnection }),
        })
        .catch(() => {}),
    ]);
    const metadata = intent.bootstrap
      ? { kabiroBootstrap: true }
      : intent.userText
        ? { kabiroUserText: intent.userText }
        : undefined;
    const admitted = await client.session.prompt({
      sessionID: intent.sessionID,
      id: intent.promptID,
      text: intent.text,
      ...(intent.skills.length && { skills: intent.skills }),
      ...(metadata && { metadata }),
      delivery: "queue",
      resume: true,
    });
    if (!admitted?.id) throw new Error("OpenCode returned an invalid durable admission");
    return client;
  }

  async function ensureRunWorkspace(ticketID: string, userID: string) {
    let current = await requireActiveTicketWorkspace(database, ticketID);
    if (
      !current.workspaceID ||
      current.workspaceState !== "ready" ||
      !hub.connected(current.workspaceID)
    ) {
      await runtime.startPersisted(ticketID, userID);
      current = await requireActiveTicketWorkspace(database, ticketID);
    }
    return current;
  }

  async function executeRun(run: ActiveRun, intent: BuildIntent) {
    const ticketID = run.changeId as string;
    const signal = AbortSignal.any([observation.signal, run.abort.signal]);
    try {
      const current = await ensureRunWorkspace(ticketID, run.userId);
      signal.throwIfAborted();
      if (!current.workspaceID) throw new Error("Ticket Sandbox was not created");
      const workspaceID = current.workspaceID;
      await waitForBuildSandbox(
        workspaceID,
        async () => {
          const c = await requireActiveTicketWorkspace(database, ticketID);
          return {
            active: activeRuns.get(run.id) !== undefined,
            runtimeAttemptID: c.workspaceID,
            runtimeState: c.workspaceState,
          };
        },
        () => closed || signal.aborted,
        hub,
        signal,
      );
      run.attemptId = workspaceID;
      await setTicketState(
        database.db,
        ticketID,
        intent.isReview ? "reviewing" : "building",
        null,
        intent.sessionID,
      );
      notifyActivity(ticketID);
      const client = await dispatchPrompt(run, intent, workspaceID, current, signal);
      notifyActivity(ticketID);
      const result = await observeRun(run, intent, client, workspaceID, signal);
      if (result.state === "stopped" || closed || activeRuns.get(run.id) !== run) return;
      await usageJournal.settle(run.id).catch(() => {});
      if (result.state === "failed")
        return void (await failRun(run, ticketID, intent.isReview, result.error));
      const summary = intent.isReview
        ? await settleReviewSuccess(run, signal)
        : ((await commitRun(run, workspaceID)).summary ??
          "OpenCode ended this Build turn. Source submission and independent Verification are separate steps; Delivery still requires approval.");
      activeRuns.finish(run.id, {
        scope: changeOutcomeScope(ticketID),
        observation: buildTurnObservation(run, "completed", summary),
      });
      trackBg(
        archives.snapshotTurn({
          changeID: ticketID,
          turnID: run.id,
          runtimeAttemptID: workspaceID,
          sessionID: intent.sessionID,
          promptInputs: new Map([[intent.promptID, intent.bootstrap ? null : intent.userText]]),
        }),
      );
    } catch (cause) {
      if (!signal.aborted && activeRuns.get(run.id) === run) {
        await usageJournal.settle(run.id).catch(() => {});
        await failRun(run, ticketID, intent.isReview, cause);
      }
    } finally {
      await browser?.closeTurn(run.id);
      activeRuns.finish(run.id);
      notifyActivity(ticketID);
    }
  }

  const startExecution = (run: ActiveRun, intent: BuildIntent) => {
    const work = executeRun(run, intent);
    run.done = work;
    trackBg(work, run.changeId ?? undefined);
    return run.id;
  };
  const runDirect = async (changeID: string, prepare: () => Promise<PreparedRun>) => {
    if (closed) throw new Error("Agent controller is closed");
    const { run, intent } = await prepare();
    if (!activeRuns.start(run))
      throw new CommandError("conflict", "The Change Agent already owns active Build work");
    return loadView(changeID, startExecution(run, intent));
  };
  const admitIn = async (
    tx: DbExecutor,
    changeID: string,
    userID: string,
    input: BuildRunInput,
    launchOnCommit: boolean,
  ) => {
    if (closed) throw new Error("Agent controller is closed");
    const { run, intent } = await prepareBuildRunIn(
      database,
      tx,
      changeID,
      userID,
      input,
      buildOpts,
    );
    if (closed || !activeRuns.start(run))
      throw new CommandError("conflict", "The Change Agent already owns active Build work");
    try {
      await tx
        .update(ticket)
        .set({ deliveryState: "building", deliveryError: null, updatedAt: query`now()` })
        .where(eq(ticket.id, changeID));
    } catch (cause) {
      activeRuns.finish(run.id);
      throw cause;
    }
    return {
      turnId: run.id,
      turn: { id: run.id },
      replayed: false,
      commit: () => {
        if (closed) return activeRuns.finish(run.id);
        if (launchOnCommit) startExecution(run, intent);
        else pendingIntents.set(run.id, intent);
      },
      rollback: () => {
        pendingIntents.delete(run.id);
        activeRuns.finish(run.id);
      },
    };
  };

  return {
    async shutdown() {
      closed = true;
      for (const id of pendingIntents.keys()) activeRuns.finish(id);
      pendingIntents.clear();
      observation.abort();
      if (ownsEvents) await nativeEvents.shutdown();
      while (background.size) await Promise.allSettled([...background]);
      await browser?.recover();
    },
    async recover() {
      const stuck = await database.db
        .update(ticket)
        .set({
          deliveryState: "failed",
          deliveryError:
            "Execution was interrupted by a server restart. Send a message to continue.",
          updatedAt: query`now()`,
        })
        .where(inArray(ticket.deliveryState, ["building", "reviewing"]))
        .returning({ id: ticket.id });
      await database.db
        .update(verification)
        .set({ reviewState: "incomplete", updatedAt: query`now()` })
        .where(eq(verification.reviewState, "running"));
      for (const row of stuck) await notifyChangeById(database.db, row.id).catch(() => {});
    },
    async dispatchPending(options?: { changeID?: string; attemptID?: string }): Promise<boolean> {
      if (closed || !pendingIntents.size) return false;
      const targets = options?.changeID
        ? [activeRuns.byChange(options.changeID)].filter((r): r is ActiveRun => Boolean(r))
        : options?.attemptID
          ? activeRuns
              .all()
              .filter(
                (r) =>
                  r.attemptId === options.attemptID ||
                  (r.changeId !== null &&
                    ticketWorkspaceIdentity(r.changeId).workspaceID === options.attemptID),
              )
          : activeRuns.all();
      let launched = false;
      for (const run of targets) {
        const intent = pendingIntents.get(run.id);
        if (!intent) continue;
        pendingIntents.delete(run.id);
        startExecution(run, intent);
        launched = true;
      }
      return launched;
    },
    start: (changeID: string, userID: string, codingReasoning?: CodingReasoning, text?: string) =>
      runDirect(changeID, () =>
        prepareBuildRun(database, changeID, userID, startInput(codingReasoning, text), buildOpts),
      ),
    admitStartIn: (
      tx: DbExecutor,
      changeID: string,
      userID: string,
      codingReasoning?: CodingReasoning,
      text?: string,
    ) => admitIn(tx, changeID, userID, startInput(codingReasoning, text), false),
    prompt: (
      changeID: string,
      text: string,
      userID: string,
      commandId: string,
      repair = false,
      personal = true,
    ) =>
      runDirect(changeID, () =>
        prepareBuildRun(
          database,
          changeID,
          userID,
          { kind: repair ? "change-repair" : "change-prompt", commandId, text, personal },
          buildOpts,
        ),
      ),
    admitPromptIn: (
      tx: DbExecutor,
      changeID: string,
      userID: string,
      text: string,
      commandId: string,
    ) => admitIn(tx, changeID, userID, { kind: "change-prompt", commandId, text }, true),
    onCandidateCommitted: (listener: (changeID: string) => void) => {
      committedListeners.add(listener);
      return () => committedListeners.delete(listener);
    },
    review: (changeID: string, reviewID: string, userID: string, changedFiles?: string) =>
      runDirect(changeID, () =>
        prepareReviewRun(
          database,
          changeID,
          reviewID,
          userID,
          async (sql, ctx) => {
            const [modelId, modelConnection] = await Promise.all([
              modelSettings.resolve("build", sql, { ...ctx, personal: false }),
              modelConnections.reference("build", sql),
            ]);
            return { modelId, ...(modelConnection && { modelConnection }) };
          },
          changedFiles,
        ),
      ),
    async stop(changeID: string, includeNav = true) {
      const active = activeRuns.byChange(changeID);
      if (active) pendingIntents.delete(active.id);
      const stoppedRun = await stop.persist(changeID);
      notifyActivity(changeID);
      await browser?.closeChange(changeID);
      await stop.confirm(changeID, stoppedRun).catch(() => {});
      return loadView(changeID, undefined, true, includeNav);
    },
    get: loadView,
  };
}

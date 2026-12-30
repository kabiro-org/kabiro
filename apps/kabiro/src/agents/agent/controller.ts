import { and, eq, exists, inArray, isNotNull, isNull, ne, or, sql as query } from "drizzle-orm";
import type { createDatabase, DbExecutor } from "#db/client";
import { notifyAgentActivity, notifyChangeById } from "#db/invalidation";
import { authUser, project, ticket, verification, workspace } from "#db/schema";
import {
  changeAgentHandBackInput,
  changeAgentPromptInput,
  changeAgentRewindInput,
  type CodingAdmission,
  codingAdmissionInput,
  composeSteeringNotePrompt,
  type HumanControlLease,
} from "#domain/agent-execution";
import { type CodingReasoning, codingReasoningInput } from "#domain/models";
import { candidateReviewPermissions, candidateReviewResultInput } from "#domain/review";
import { nativeLifecycleWindowMS, substrateRepositoryCloneURL } from "#domain/runtime";
import type { ForgeClient } from "../../coding/delivery/state";
import {
  type createRuntimeController,
  NO_CHANGES_TO_COMMIT,
  prepareAndPushChangeCommit,
  pushLocalChangeCommits,
  type RuntimeHub,
  RuntimeParentOperationError,
  readWorkspaceGitStatus,
} from "../../coding/runtime/api";
import type { RuntimeAttempt } from "../../coding/runtime/contracts";
import { waitForRuntimeCondition } from "../../coding/runtime/demand";
import { declaredAppName, parseSpecSystemContract } from "../../coding/runtime/substrate-template";
import { projectAuthorityIn, projectDevelopmentAuthorityIn } from "../../platform/access/authority";
import { reportFailure } from "../../platform/server/failure-log";
import { recordUsageDuration } from "../../platform/usage/api";
import { CommandError } from "../../shared/command-error";
import { buildExecutionProvenanceIn } from "../../coding/delivery/provenance";
import { type ActiveRun, activeRuns, ticketOperationQueue } from "../active-runs";
import { createModelsController } from "../models/api";
import type { createBuildBrowserController } from "./browser-controller";
import {
  type AgentMessage,
  type AgentTodoItem,
  type AgentView,
  sliceIncrementalMessages,
} from "./contracts";
import {
  bounded,
  extractOpenCodeTodos,
  navigationMessages,
  projectOpenCodeSession,
  readableError,
} from "./message-projection";
import {
  connectOpenCodeBrowser,
  createAttemptOpenCodeClient,
  createOpenCodeSessions,
  readOpenCodeWorkspace,
} from "./opencode-adapter";
import {
  type BuildRunInput,
  prepareBuildRun,
  prepareBuildRunIn,
  prepareReviewRun,
} from "./prepare-run";
import { createSessionArchives } from "./session-archive";
import { createChangeAgentStop } from "./stop";
import { buildTurnObservation, changeOutcomeScope, readTurnObservation } from "./turn-observation";
import { createWorkspaceDispatch } from "./workspace-dispatch";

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

async function readTicketWorkspace(
  database: Database,
  ticketID: string,
  runtime?: RuntimeController,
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
      humanControl: ticket.humanControl,
      deliveryError: ticket.deliveryError,
      trashedAt: ticket.trashedAt,
      repositoryURL: project.repositoryUrl,
      workspaceID: workspace.id,
      workspaceActorUID: workspace.actorUid,
      workspaceSpec: workspace.spec,
      sessionID: ticket.opencodeSessionId,
    })
    .from(ticket)
    .innerJoin(project, eq(project.id, ticket.projectId))
    .leftJoin(workspace, and(eq(workspace.ticketId, ticket.id), eq(workspace.kind, "ticket")))
    .where(eq(ticket.id, ticketID))
    .limit(1);
  return row
    ? {
        ...row,
        workspaceState: row.workspaceID
          ? ((await runtime?.get?.(row.workspaceID))?.state ?? "unknown")
          : null,
      }
    : null;
}

async function requireActiveTicketWorkspace(
  database: Database,
  ticketID: string,
  runtime?: RuntimeController,
) {
  const row = await readTicketWorkspace(database, ticketID, runtime);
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
  const out: Array<{ id: string; commandId: string; role: "user"; text: string; at: number }> = [];
  if (live.promptId && live.promptText && !seen?.has(live.promptId))
    out.push({
      id: live.promptId,
      commandId: live.commandId,
      role: "user" as const,
      text: bounded(live.promptText, 8_000),
      at: live.startedAt,
    });
  for (const steer of live.pendingSteers ?? [])
    if (!seen?.has(steer.id))
      out.push({
        id: steer.id,
        commandId: steer.commandId,
        role: "user" as const,
        text: bounded(steer.text, 8_000),
        at: steer.at,
      });
  return out;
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

const startInput = (
  codingReasoning?: CodingReasoning,
  text?: string,
  personal = true,
): BuildRunInput => ({
  kind: "change-start",
  ...(codingReasoning && { codingReasoning }),
  ...(text?.trim() && { text: text.trim() }),
  personal,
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

const setTicketError = async (
  tx: DbExecutor,
  ticketID: string,
  deliveryError: string | null,
  admissionID?: string,
) => {
  const updated = await tx
    .update(ticket)
    .set({
      deliveryError,
      updatedAt: query`now()`,
    })
    .where(
      and(
        eq(ticket.id, ticketID),
        admissionID ? eq(query<string>`${ticket.codingAdmission}->>'id'`, admissionID) : undefined,
      ),
    )
    .returning({ id: ticket.id });
  if (updated.length) await notifyChangeById(tx, ticketID);
  return updated.length > 0;
};

export function createAgentController(
  database: Database,
  hub: RuntimeHub,
  runtime: RuntimeController,
  browser?: ReturnType<typeof createBuildBrowserController>,
  models?: {
    controller?: ReturnType<typeof createModelsController>;
    allowedOrigins?: readonly string[];
    sessions?: ReturnType<typeof createOpenCodeSessions>;
    forge?: ForgeClient;
    onControlChanged?: (workspaceID: string, allowedWriterUserID: string | null) => void;
  },
) {
  const observation = new AbortController();
  const clientFor = (id: string) => createAttemptOpenCodeClient(hub, id);
  const ownsSessions = !models?.sessions;
  const nativeSessions = models?.sessions ?? createOpenCodeSessions(clientFor);
  const background = new Set<Promise<void>>();
  const checkoutDirs = new Map<string, string>();
  const dispatchWorkspace = createWorkspaceDispatch(database, hub, nativeSessions);
  const committedListeners = new Set<(changeID: string) => void>();
  const archives = createSessionArchives(database, nativeSessions.messages);
  const modelController =
    models?.controller ??
    createModelsController(database, {
      ...(models?.allowedOrigins && { allowedOrigins: models.allowedOrigins }),
    });
  const stop = createChangeAgentStop(database, hub, nativeSessions);
  let closed = false;
  const recoverable = or(
    isNotNull(ticket.codingAdmission),
    exists(
      database.db
        .select({ one: query`1` })
        .from(verification)
        .where(and(eq(verification.ticketId, ticket.id), eq(verification.reviewState, "running"))),
    ),
  );

  const buildOpts = {
    model: (sql: DbExecutor, ctx: { projectID: string; userID: string; personal?: boolean }) =>
      modelController.resolveRole("build", sql, ctx),
  };

  const invalidateLiveMessages = (workspaceID?: string) => nativeSessions.invalidate(workspaceID);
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
        const [page, checkoutDirectory] = await Promise.all([
          nativeSessions.messages(wsID, sessionID),
          includeNav ? resolveCheckoutDir(wsID, clientFor(wsID)) : undefined,
        ]);
        return {
          messages: projectOpenCodeSession(page, { admittedInputs: liveInput, checkoutDirectory })
            .messages,
          todos: extractOpenCodeTodos(page),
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
    includeNav = true,
    afterMessageId?: string,
  ) {
    const [turn, row, live] = [
      readTurnObservation({ changeID: ticketID, ...(turnID && { turnID }) }),
      await readTicketWorkspace(database, ticketID, runtime),
      activeRuns.byChange(ticketID),
    ];
    const wsID = row?.workspaceID;
    const liveInput = buildLiveInputMap(live, row?.sessionID);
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
    const sessionAvailable = Boolean(
      wsID && row.sessionID && !row.sessionID.startsWith("ses_kabiro_review_"),
    );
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

  async function handleCommitFailure(ticketID: string, headSHA: string | null, cause: unknown) {
    const noChanges =
      cause instanceof RuntimeParentOperationError &&
      cause.action === "git-prepare-commit" &&
      cause.message === NO_CHANGES_TO_COMMIT;
    const detail = noChanges
      ? `This turn changed no files, so there is nothing new to submit.${headSHA ? " The earlier submission is unchanged." : ""}`
      : bounded(readableError(cause), 2_000);
    await setTicketError(database.db, ticketID, noChanges ? null : detail);
    if (!noChanges) throw cause;
    return { committed: false, summary: detail };
  }

  async function commitRun(
    run: ActiveRun,
    workspaceID: string,
  ): Promise<{ committed: boolean; summary?: string }> {
    if (closed || !run.changeId) return { committed: false };
    const ticketID = run.changeId;
    const row = await readTicketWorkspace(database, ticketID, runtime);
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
      const executionReceipt =
        run.kind === "build" || run.kind === "repair"
          ? await buildExecutionProvenanceIn(database.db, {
              runId: run.id,
              kind: run.kind,
              commitSha: commitSHA,
              userId: run.userId,
              modelId: run.modelId,
              connectionId: run.modelConnection?.connectionID ?? null,
              skillRevisionIds: run.skillRevisionIds,
            }).catch((cause) => {
              reportFailure("Execution provenance capture failed", { ticketId: ticketID })(cause);
              return null;
            })
          : null;
      const [committed] = await database.db
        .update(ticket)
        .set({
          headSha: commitSHA,
          lastExecutionReceipt: executionReceipt,
          deliveryError: null,
          updatedAt: query`now()`,
        })
        .where(
          and(
            eq(ticket.id, ticketID),
            query`COALESCE(${ticket.headSha}, ${ticket.baseSha}) = ${expectedParentSHA}`,
            eq(query<string>`${ticket.codingAdmission}->>'id'`, run.id),
            isNull(ticket.deliveryApproval),
            isNull(ticket.mergeSha),
            isNull(ticket.trashedAt),
            ne(ticket.state, "cancelled"),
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
    const contract = parseSpecSystemContract(current.workspaceSpec?.systemContract);
    const apps = contract?.apps.map((app) => declaredAppName(app.id, contract.primaryApp)) ?? [];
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

  async function settleReviewSuccess(run: ActiveRun) {
    if (!run.reviewId) return "Review completed.";
    const [row] = await database.db
      .select({ result: verification.reviewResult })
      .from(verification)
      .where(eq(verification.reviewId, run.reviewId))
      .limit(1);
    const parsed = candidateReviewResultInput.safeParse(row?.result);
    const result = parsed.success ? parsed.data : null;
    const nextState = result?.verdict ?? "incomplete";
    await database.db.transaction(async (tx) => {
      await setReviewState(tx, run.reviewId as string, nextState);
      if (run.changeId)
        await setTicketError(
          tx,
          run.changeId,
          result
            ? null
            : "Independent review ended without an accepted report. Retry review before Delivery.",
        );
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
    const failed = await database.db.transaction(async (tx) => {
      if (!(await setTicketError(tx, ticketID, summary, run.id))) return false;
      if (isReview && run.reviewId) await setReviewState(tx, run.reviewId, "incomplete");
      return true;
    });
    if (!failed) return;
    activeRuns.finish(run.id, {
      scope: changeOutcomeScope(ticketID),
      observation: buildTurnObservation(run, "failed", summary),
    });
  }

  async function dispatchPrompt(
    run: ActiveRun,
    intent: BuildIntent,
    workspaceID: string,
    current: TicketWorkspaceRow,
    signal: AbortSignal,
  ) {
    const metadata = intent.bootstrap
      ? { kabiroBootstrap: true }
      : intent.userText
        ? { kabiroUserText: intent.userText }
        : undefined;
    return dispatchWorkspace({
      workspaceID,
      workspaceActorUID: current.workspaceActorUID,
      signal,
      authorized: () => !closed && !signal.aborted && activeRuns.get(run.id) === run,
      ...(!intent.isReview && { skillManifest: intent.skillManifest }),
      beforeEnsure: async () => {
        if (intent.isReview && run.commitSha) {
          await prepareReviewApps(workspaceID, current, run.commitSha, signal);
          if (run.reviewId) await setReviewState(database.db, run.reviewId, "running", ["pending"]);
        }
      },
      session: {
        hasSession: !intent.bootstrap,
        sessionID: intent.sessionID,
        title: intent.title,
        modelID: run.modelId,
        variant: run.codingReasoning,
        permissions: sessionPermissions(run, intent.isReview),
      },
      afterEnsure: async (client) => {
        if (run.subagentModelId)
          await client.experimental.config
            .update(
              {
                agents: {
                  explore: { model: `kabiro/${run.subagentModelId}` },
                  general: { model: `kabiro/${run.subagentModelId}` },
                },
              },
              { signal },
            )
            .catch(reportFailure("Ticket Build subagent config update unavailable"));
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
        ]);
      },
      usage: {
        operationID: `turn:${run.id}`,
        projectID: run.projectId,
        ticketID: run.ticketId ?? run.changeId ?? null,
        userID: run.userId,
        purpose: "coding",
        modelID: run.modelId,
        ...(run.modelConnection && { modelConnection: run.modelConnection }),
      },
      beforePrompt: () => requireAdmission(run, signal),
      prompt: {
        sessionID: intent.sessionID,
        id: intent.promptID,
        text: intent.text,
        ...(intent.skills.length && { skills: intent.skills }),
        ...(metadata && { metadata }),
        delivery: "queue",
        resume: true,
      },
    });
  }

  async function requireAdmission(run: ActiveRun, signal: AbortSignal) {
    // Admission is Kabiro authority; project code can edit native session metadata.
    const [saved] = await database.db
      .select({ id: ticket.id })
      .from(ticket)
      .where(
        and(
          eq(ticket.id, run.changeId as string),
          eq(query<string>`${ticket.codingAdmission}->>'id'`, run.id),
        ),
      );
    signal.throwIfAborted();
    if (!saved || activeRuns.get(run.id) !== run)
      throw new CommandError("conflict", "Coding admission was revoked before dispatch");
  }

  async function ensureRunWorkspace(ticketID: string, userID: string) {
    let current = await requireActiveTicketWorkspace(database, ticketID, runtime);
    if (
      !current.workspaceID ||
      current.workspaceState !== "ready" ||
      !hub.connected(current.workspaceID)
    ) {
      await runtime.startPersisted(ticketID, userID);
      current = await requireActiveTicketWorkspace(database, ticketID, runtime);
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
      const ready = await waitForRuntimeCondition({
        workspaceID,
        hub,
        signal,
        timeoutMS: nativeLifecycleWindowMS,
        initialDelayMS: 1_000,
        check: async () => {
          if (closed || signal.aborted || activeRuns.get(run.id) !== run) return "stop";
          const c = await requireActiveTicketWorkspace(database, ticketID, runtime);
          if (c.workspaceID !== workspaceID)
            throw new CommandError("conflict", "The Sandbox changed before Build dispatch");
          if (c.workspaceState === "failed" || c.workspaceState === "stopped")
            throw new CommandError(
              "unavailable",
              "Ticket Sandbox failed before the coding agent became ready",
            );
          return c.workspaceState === "ready" && hub.connected(workspaceID) ? "done" : "wait";
        },
      });
      if (!ready) throw new CommandError("unavailable", "Implementation startup was not confirmed");
      run.attemptId = workspaceID;
      models?.onControlChanged?.(workspaceID, null);
      await setTicketError(database.db, ticketID, null, run.id);
      notifyActivity(ticketID);
      await finishObservation(run, intent, workspaceID, signal, () =>
        dispatchPrompt(run, intent, workspaceID, current, signal),
      );
    } catch (cause) {
      if (!signal.aborted && activeRuns.get(run.id) === run) {
        await failRun(run, ticketID, intent.isReview, cause);
        await clearAdmission(run);
      }
    } finally {
      await browser?.closeTurn(run.id);
      activeRuns.finish(run.id);
      notifyActivity(ticketID);
    }
  }

  const clearAdmission = (run: ActiveRun) =>
    database.db
      .update(ticket)
      .set({ codingAdmission: null })
      .where(
        and(
          eq(ticket.id, run.changeId as string),
          eq(query<string>`${ticket.codingAdmission}->>'id'`, run.id),
        ),
      );

  async function settleObservationResult(
    run: ActiveRun,
    intent: Pick<BuildIntent, "sessionID" | "promptID" | "bootstrap" | "userText" | "isReview">,
    workspaceID: string,
    startedAt: number,
    result: Parameters<Parameters<typeof nativeSessions.execute>[3]["onSettled"]>[0],
  ) {
    const ticketID = run.changeId as string;
    if (closed || activeRuns.get(run.id) !== run) return;
    await recordUsageDuration(database, `turn:${run.id}`, Date.now() - startedAt).catch(() => {});
    if (result.input?.type === "user" && !intent.userText && !intent.bootstrap) {
      intent.bootstrap = result.input.metadata?.["kabiroBootstrap"] === true;
      intent.userText = intent.bootstrap
        ? null
        : String(result.input.metadata?.["kabiroUserText"] ?? result.input.text);
      run.promptText = intent.userText ?? undefined;
    }
    if (result.state === "stopped") return void (await stop.persist(ticketID, "user"));
    if (result.state === "failed")
      return void (await failRun(run, ticketID, intent.isReview, result.error));
    const summary = intent.isReview
      ? await settleReviewSuccess(run)
      : ((await commitRun(run, workspaceID)).summary ??
        "The coding agent ended this Build turn. Source submission and independent Verification are separate steps; Delivery still requires approval.");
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
        promptInputs: new Map([
          [intent.promptID, intent.bootstrap ? null : intent.userText],
          ...(run.pendingSteers ?? []).map((s): [string, string | null] => [s.id, s.text]),
        ]),
      }),
    );
  }

  async function finishObservation(
    run: ActiveRun,
    intent: Pick<BuildIntent, "sessionID" | "promptID" | "bootstrap" | "userText" | "isReview">,
    workspaceID: string,
    signal: AbortSignal,
    dispatch?: () => Promise<unknown>,
  ) {
    const ticketID = run.changeId as string;
    const startedAt = Date.now();
    await nativeSessions.execute(workspaceID, intent.sessionID, intent.promptID, {
      signal,
      ...(dispatch && { dispatch }),
      onNotify: () =>
        void notifyObservation(run, workspaceID).catch(reportFailure("Coding observation")),
      release: () => clearAdmission(run),
      onError: (cause) => failRun(run, ticketID, intent.isReview, cause),
      onObservationError: reportFailure("Coding observation is unavailable"),
      onSettled: (result) =>
        ticketOperationQueue.run(ticketID, () =>
          settleObservationResult(run, intent, workspaceID, startedAt, result),
        ),
    });
  }

  async function endUnavailableWorkspace(
    row: Pick<TicketWorkspaceRow, "changeID" | "workspaceState">,
    admissionID: string | null,
    error?: string,
  ) {
    await database.db.transaction(async (tx) => {
      const updated = await tx
        .update(ticket)
        .set({
          codingStoppedAt: row.workspaceState === "stopped" ? query`now()` : null,
          deliveryError:
            error ??
            (row.workspaceState === "ready"
              ? "This earlier Coding request has no recoverable admission. Start it again."
              : "The Ticket Workspace ended before the Coding request could finish."),
          codingAdmission: null,
          updatedAt: query`now()`,
        })
        .where(
          and(
            eq(ticket.id, row.changeID),
            admissionID
              ? eq(query<string>`${ticket.codingAdmission}->>'id'`, admissionID)
              : isNull(ticket.codingAdmission),
          ),
        )
        .returning({ id: ticket.id, headSHA: ticket.headSha });
      if (updated[0]?.headSHA)
        await tx
          .update(verification)
          .set({ reviewState: "incomplete", updatedAt: query`now()` })
          .where(
            and(
              eq(verification.ticketId, row.changeID),
              eq(verification.commitSha, updated[0].headSHA),
              eq(verification.reviewState, "running"),
            ),
          );
    });
    notifyActivity(row.changeID);
  }
  async function notifyObservation(run: ActiveRun, workspaceID: string) {
    if (closed || activeRuns.get(run.id) !== run) return;
    if (hub.connected(workspaceID) && run.attemptId === workspaceID) {
      await notifyAgentActivity(database.db, run.projectId, run.changeId as string);
      return;
    }
    const row = await readTicketWorkspace(database, run.changeId as string, runtime);
    if (row && row.workspaceID !== workspaceID) {
      run.abort.abort();
      return;
    }
    if (row && (row.workspaceState === "failed" || row.workspaceState === "stopped")) {
      await endUnavailableWorkspace(row, run.id);
      run.abort.abort();
      return;
    }
    await notifyAgentActivity(database.db, run.projectId, run.changeId as string);
  }

  async function recoverWorkspace(workspaceID: string) {
    if (closed) return;
    const [binding] = await database.db
      .select({ id: ticket.id, admission: ticket.codingAdmission })
      .from(ticket)
      .innerJoin(workspace, and(eq(workspace.ticketId, ticket.id), eq(workspace.kind, "ticket")))
      .where(and(eq(workspace.id, workspaceID), recoverable));
    if (!binding || activeRuns.hasActiveChange(binding.id)) return;
    const row = await requireActiveTicketWorkspace(database, binding.id, runtime);
    if (row.workspaceState === "failed" || row.workspaceState === "stopped") {
      await endUnavailableWorkspace(row, binding.admission?.id ?? null);
      return;
    }
    if (!binding.admission) {
      await endUnavailableWorkspace(row, null);
      return;
    }
    if (!hub.connected(workspaceID)) return;
    if (!row.sessionID) return;
    const parsed = codingAdmissionInput.safeParse(binding.admission);
    if (!parsed.success) return;
    const admitted = parsed.data;
    const authority = await projectAuthorityIn(database.db, admitted.userId, row.projectID)
      .then(() => true)
      .catch((cause) => {
        if (
          !(cause instanceof CommandError) ||
          !["forbidden", "unauthenticated"].includes(cause.code)
        )
          throw cause;
        return null;
      });
    if (!authority) {
      await endUnavailableWorkspace(
        row,
        admitted.id,
        "The execution owner no longer has permission to run Coding.",
      );
      return;
    }
    const recovered = await createAdmittedObservation(row, workspaceID, row.sessionID, admitted);
    if (!recovered || closed || !activeRuns.start(recovered.run)) return;
    const { run, intent } = recovered;
    const signal = AbortSignal.any([observation.signal, run.abort.signal]);
    const work = finishObservation(run, intent, workspaceID, signal)
      .catch(async (cause) => {
        if (!signal.aborted && activeRuns.get(run.id) === run)
          await failRun(run, row.changeID, intent.isReview, cause);
      })
      .finally(async () => {
        await browser?.closeTurn(run.id);
        activeRuns.finish(run.id);
        notifyActivity(row.changeID);
      });
    run.done = work;
    trackBg(work, row.changeID);
  }
  async function createAdmittedObservation(
    row: TicketWorkspaceRow,
    workspaceID: string,
    sessionID: string,
    admitted: CodingAdmission,
  ) {
    const promptID = `msg_kabiro_${admitted.id.replaceAll("-", "")}`;
    const [review] =
      admitted.kind === "review"
        ? await database.db
            .select({ id: verification.id, sha: verification.commitSha })
            .from(verification)
            .where(
              and(
                eq(verification.ticketId, row.changeID),
                eq(verification.reviewId, admitted.commandId),
              ),
            )
        : [];
    if (admitted.kind === "review" && review?.sha !== row.headSHA) return;
    const run: ActiveRun = {
      ...admitted,
      codingReasoning: codingReasoningInput.safeParse(admitted.codingReasoning).data,
      projectId: row.projectID,
      ticketId: row.changeID,
      changeId: row.changeID,
      conversationId: null,
      attemptId: workspaceID,
      abort: new AbortController(),
      sessionId: sessionID,
      promptId: promptID,
      startedAt: Date.now(),
      ...(review
        ? {
            reviewId: admitted.commandId,
            verificationId: review.id,
            commitSha: review.sha,
            baseSha: row.baseSHA ?? undefined,
          }
        : {}),
    };
    return {
      run,
      intent: {
        sessionID,
        promptID,
        bootstrap: false,
        userText: null,
        isReview: admitted.kind === "review",
      },
    };
  }
  const detachRecovery = nativeSessions.recoverOnReady(
    hub,
    recoverWorkspace,
    reportFailure("Coding recovery"),
  );

  async function readDeveloperAuthor(userID: string) {
    const [u] = await database.db
      .select({ name: authUser.name, email: authUser.email })
      .from(authUser)
      .where(eq(authUser.id, userID))
      .limit(1);
    return {
      name: u?.name?.trim() || "Developer",
      email: u?.email?.trim() || "developer@localhost",
    };
  }

  async function ensureWorkspaceConnectedForSync(
    ticketID: string,
    userID: string,
    initial: TicketWorkspaceRow,
  ): Promise<TicketWorkspaceRow & { workspaceID: string }> {
    let row = initial;
    if (!row.workspaceID) throw new CommandError("unavailable", "Ticket Workspace is unavailable.");
    if (row.workspaceState === "ready" && hub.connected(row.workspaceID))
      return row as TicketWorkspaceRow & { workspaceID: string };
    row = await ensureRunWorkspace(ticketID, userID);
    const wsID = row.workspaceID;
    const ready =
      wsID && row.workspaceState === "ready" && hub.connected(wsID)
        ? true
        : wsID && (row.workspaceState === "starting" || row.workspaceState === "ready")
          ? await waitForRuntimeCondition({
              workspaceID: wsID,
              hub,
              signal: observation.signal,
              timeoutMS: Math.min(nativeLifecycleWindowMS, 30_000),
              initialDelayMS: 500,
              check: async () => {
                if (closed) return "stop";
                const current = await requireActiveTicketWorkspace(database, ticketID, runtime);
                if (current.workspaceState !== "starting" && current.workspaceState !== "ready")
                  return "stop";
                return current.workspaceState === "ready" && hub.connected(wsID) ? "done" : "wait";
              },
            })
          : false;
    row = await requireActiveTicketWorkspace(database, ticketID, runtime);
    if (
      !ready ||
      !row.workspaceID ||
      row.workspaceState !== "ready" ||
      !hub.connected(row.workspaceID)
    )
      throw new CommandError(
        "unavailable",
        "Wake the Ticket Workspace before handing back so human edits can be committed cleanly.",
      );
    return row as TicketWorkspaceRow & { workspaceID: string };
  }

  async function updateSyncedTicketHead(
    ticketID: string,
    userID: string,
    expectedRemoteHead: string,
    nextSHA: string,
  ) {
    const updated = await database.db
      .update(ticket)
      .set({
        headSha: nextSHA,
        lastExecutionReceipt: {
          runId: `handover:${nextSHA.slice(0, 12)}`,
          kind: "personal",
          commitSha: nextSHA,
          userId: userID,
          modelId: null,
          provider: null,
          connectionId: null,
          connectionLabel: null,
          skillRevisionIds: [],
          completedAt: new Date().toISOString(),
        },
        codingStoppedAt: null,
        deliveryError: null,
        updatedAt: query`now()`,
      })
      .where(
        and(
          eq(ticket.id, ticketID),
          isNull(ticket.codingAdmission),
          or(
            isNull(ticket.humanControl),
            eq(query<string>`${ticket.humanControl}->>'userId'`, userID),
          ),
          query`COALESCE(${ticket.headSha}, ${ticket.baseSha}) = ${expectedRemoteHead}`,
          isNull(ticket.deliveryApproval),
          isNull(ticket.mergeSha),
          isNull(ticket.trashedAt),
          ne(ticket.state, "cancelled"),
        ),
      )
      .returning({ id: ticket.id });
    if (!updated.length)
      throw new CommandError(
        "conflict",
        "Ticket state changed during handback synchronization. Retry.",
      );
    await notifyChangeById(database.db, ticketID);
  }

  async function syncHumanEditsBeforeAgentTurn(
    ticketID: string,
    userID: string,
    commitMessage?: string,
  ): Promise<string | undefined> {
    const initial = await requireActiveTicketWorkspace(database, ticketID, runtime);
    if (initial.humanControl && initial.humanControl.userId !== userID)
      throw new CommandError(
        "conflict",
        `${initial.humanControl.userName} currently has control of this Ticket Workspace.`,
      );
    if (!initial.workspaceID || !initial.branchName || !initial.baseSHA) return undefined;
    const row = await ensureWorkspaceConnectedForSync(ticketID, userID, initial);
    const branchName = row.branchName as string;
    models?.onControlChanged?.(row.workspaceID, null);
    const status = await readWorkspaceGitStatus(hub, row.workspaceID, branchName);
    if (status.branch && status.branch !== branchName)
      throw new CommandError(
        "conflict",
        `Switch the Ticket Workspace back to branch ${branchName} before handing back to the agent.`,
      );
    const expectedRemoteHead = row.headSHA ?? (row.baseSHA as string);
    const repoURL = substrateRepositoryCloneURL(row.repositoryURL, row.workspaceSpec);
    if (status.files.length > 0) {
      const author = await readDeveloperAuthor(userID);
      const commitSHA = await prepareAndPushChangeCommit(
        (attemptID, op) => hub.parentOperation(attemptID, op),
        {
          attemptID: row.workspaceID,
          operationId: crypto.randomUUID(),
          prepareAction: "git-prepare-commit",
          expectedPrepareSha: status.head || expectedRemoteHead,
          expectedPushSha: expectedRemoteHead,
          mergeParentSha: "",
          commitMessage: commitMessage?.trim() || "Human edits before handback",
          authorName: author.name,
          authorEmail: author.email,
          branch: branchName,
          repositoryURL: repoURL,
          binding: row.workspaceSpec,
        },
      );
      await updateSyncedTicketHead(ticketID, userID, expectedRemoteHead, commitSHA);
      const files = status.files
        .slice(0, 20)
        .map((f) => f.path)
        .join(", ");
      return [
        `Human developer ${author.name} committed edits (${commitSHA.slice(0, 12)}) before handing back:`,
        `Files: ${files}${status.files.length > 20 ? ", …" : ""}`,
        `Inspect \`git show ${commitSHA.slice(0, 12)}\` if needed and build cleanly on top of these changes.`,
      ].join("\n");
    }
    if (status.head && status.head !== expectedRemoteHead) {
      await pushLocalChangeCommits((attemptID, op) => hub.parentOperation(attemptID, op), {
        attemptID: row.workspaceID,
        operationId: crypto.randomUUID(),
        expectedPushSha: expectedRemoteHead,
        commitSha: status.head,
        branch: branchName,
        repositoryURL: repoURL,
        binding: row.workspaceSpec,
      });
      await updateSyncedTicketHead(ticketID, userID, expectedRemoteHead, status.head);
      return `Human developer pushed local commits up to ${status.head.slice(0, 12)} before handing back. Inspect \`git log --stat ${expectedRemoteHead.slice(0, 12)}..${status.head.slice(0, 12)}\` if needed and build cleanly on top of these changes.`;
    }
    return undefined;
  }

  async function steerActiveRun(changeID: string, text: string, userID: string, commandId: string) {
    if (closed) throw new Error("Agent controller is closed");
    const live = activeRuns.byChange(changeID);
    if (!live || live.abort.signal.aborted) return null;
    if (live.kind === "review")
      throw new CommandError(
        "conflict",
        "Wait for independent review to finish before sending a Steering Note.",
      );
    const parsed = changeAgentPromptInput.parse({ commandId, text });
    await projectDevelopmentAuthorityIn(database.db, userID, live.projectId);
    const [saved] = await database.db
      .select({ id: ticket.id })
      .from(ticket)
      .where(
        and(eq(ticket.id, changeID), eq(query<string>`${ticket.codingAdmission}->>'id'`, live.id)),
      );
    if (!saved || activeRuns.byChange(changeID) !== live || live.abort.signal.aborted) return null;
    if (!live.attemptId || !live.sessionId || !hub.connected(live.attemptId))
      throw new CommandError("conflict", "Build is still starting. Retry in a moment.");
    const promptID = `msg_kabiro_${parsed.commandId.replaceAll("-", "")}`;
    const admitted = await clientFor(live.attemptId).session.prompt(
      {
        sessionID: live.sessionId,
        id: promptID,
        text: composeSteeringNotePrompt(parsed.text),
        delivery: "steer",
        resume: false,
        metadata: { kabiroUserText: parsed.text, kabiroSteeringNote: true },
      },
      { signal: AbortSignal.timeout(10_000) },
    );
    if (!admitted?.id)
      throw new CommandError(
        "unavailable",
        "Steering Note could not be confirmed by the coding agent. Your draft was retained.",
      );
    live.pendingSteers = [
      ...(live.pendingSteers ?? []),
      { id: promptID, commandId: parsed.commandId, text: parsed.text, at: Date.now() },
    ];
    notifyActivity(changeID, live.attemptId);
    return loadView(changeID, live.id, true, true);
  }

  async function claimTakeOverIn(
    tx: DbExecutor,
    changeID: string,
    lease: HumanControlLease,
    grant: CodingAdmission | null | undefined,
    humanControl: HumanControlLease | null,
  ) {
    const claimed = await tx
      .update(ticket)
      .set({
        codingAdmission: null,
        codingStoppedAt: null,
        deliveryError: null,
        humanControl: lease,
        updatedAt: query`now()`,
      })
      .where(
        and(
          eq(ticket.id, changeID),
          grant
            ? eq(query<string>`${ticket.codingAdmission}->>'id'`, grant.id)
            : query`${ticket.codingAdmission} is null`,
          humanControl
            ? query`${ticket.humanControl} = ${JSON.stringify(humanControl)}::jsonb`
            : isNull(ticket.humanControl),
          or(
            isNull(ticket.humanControl),
            eq(query<string>`${ticket.humanControl}->>'userId'`, lease.userId),
          ),
        ),
      )
      .returning({ id: ticket.id });
    if (!claimed.length)
      throw new CommandError("conflict", "Ticket control state changed. Retry takeover.");
    const run = activeRuns.byChange(changeID);
    if (run || grant) {
      const reviewID = run?.reviewId ?? (grant?.kind === "review" ? grant.commandId : null);
      if (run) {
        run.abort.abort();
        activeRuns.finish(run.id, {
          scope: changeOutcomeScope(changeID),
          observation: buildTurnObservation(run, "stopped", "Paused for human takeover"),
        });
      }
      if (reviewID)
        await tx
          .update(verification)
          .set({ reviewState: "incomplete", updatedAt: query`now()` })
          .where(
            and(
              eq(verification.ticketId, changeID),
              eq(verification.reviewId, reviewID),
              eq(verification.reviewState, "running"),
            ),
          );
    }
    await notifyChangeById(tx, changeID);
  }

  async function commitCheckpointRewind(
    changeID: string,
    userID: string,
    row: TicketWorkspaceRow & { workspaceID: string; branchName: string; headSHA: string },
  ) {
    const status = await readWorkspaceGitStatus(hub, row.workspaceID, row.branchName);
    if (!status.files.length) return;
    const author = await readDeveloperAuthor(userID);
    const commitSHA = await prepareAndPushChangeCommit(
      (attemptID, op) => hub.parentOperation(attemptID, op),
      {
        attemptID: row.workspaceID,
        operationId: crypto.randomUUID(),
        prepareAction: "git-prepare-commit",
        expectedPrepareSha: status.head || row.headSHA,
        expectedPushSha: row.headSHA,
        mergeParentSha: "",
        commitMessage: "Rewind to checkpoint",
        authorName: author.name,
        authorEmail: author.email,
        branch: row.branchName,
        repositoryURL: substrateRepositoryCloneURL(row.repositoryURL, row.workspaceSpec),
        binding: row.workspaceSpec,
      },
    );
    const updated = await database.db
      .update(ticket)
      .set({
        headSha: commitSHA,
        lastExecutionReceipt: {
          runId: `rewind:${commitSHA.slice(0, 12)}`,
          kind: "personal",
          commitSha: commitSHA,
          userId: userID,
          modelId: null,
          provider: null,
          connectionId: null,
          connectionLabel: null,
          skillRevisionIds: [],
          completedAt: new Date().toISOString(),
        },
        deliveryError: null,
        updatedAt: query`now()`,
      })
      .where(
        and(
          eq(ticket.id, changeID),
          isNull(ticket.codingAdmission),
          query`COALESCE(${ticket.headSha}, ${ticket.baseSha}) = ${row.headSHA}`,
          isNull(ticket.deliveryApproval),
          isNull(ticket.mergeSha),
          isNull(ticket.trashedAt),
          ne(ticket.state, "cancelled"),
        ),
      )
      .returning({ id: ticket.id });
    if (!updated.length)
      throw new CommandError("conflict", "Ticket head changed during checkpoint rewind.");
    await notifyChangeById(database.db, changeID);
    for (const listener of committedListeners) listener(changeID);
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
        .set({ deliveryError: null, updatedAt: query`now()` })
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
        startExecution(run, intent);
      },
      rollback: async () => {
        try {
          await clearAdmission(run);
        } finally {
          activeRuns.finish(run.id);
        }
      },
    };
  };

  return {
    async shutdown() {
      closed = true;
      detachRecovery();
      observation.abort();
      if (ownsSessions) await nativeSessions.shutdown();
      while (background.size) await Promise.allSettled([...background]);
      await browser?.recover();
    },
    async recover() {
      const orphaned = await database.db
        .update(verification)
        .set({ reviewState: "incomplete", updatedAt: query`now()` })
        .where(
          and(
            eq(verification.reviewState, "running"),
            exists(
              database.db
                .select({ one: query`1` })
                .from(ticket)
                .where(and(eq(ticket.id, verification.ticketId), isNull(ticket.codingAdmission))),
            ),
          ),
        )
        .returning({ ticketID: verification.ticketId });
      for (const row of orphaned) {
        await setTicketError(
          database.db,
          row.ticketID,
          "This earlier Coding request has no recoverable admission. Start it again.",
        );
      }
      const rows = await database.db
        .select({
          id: workspace.id,
          changeID: ticket.id,
          admission: ticket.codingAdmission,
          branchName: ticket.branchName,
          headSHA: ticket.headSha,
        })
        .from(ticket)
        .leftJoin(workspace, and(eq(workspace.ticketId, ticket.id), eq(workspace.kind, "ticket")))
        .where(isNotNull(ticket.codingAdmission));
      await Promise.all(
        rows.map(async (row) => {
          if (activeRuns.hasActiveChange(row.changeID)) return;
          if (row.id) return recoverWorkspace(row.id).catch(reportFailure("Coding recovery"));
          if (row.admission?.kind !== "review" && row.branchName && !row.headSHA) {
            // No native work exists. Require an explicit retry by an authorized Developer,
            // never re-admit under the Ticket creator after losing the commissioning owner.
            await endUnavailableWorkspace(
              { changeID: row.changeID, workspaceState: "stopped" },
              row.admission?.id ?? null,
              "Coding startup was interrupted before its Workspace was created. Start it again.",
            );
          } else {
            await endUnavailableWorkspace(
              { changeID: row.changeID, workspaceState: null },
              row.admission?.id ?? null,
            );
          }
        }),
      );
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
      personal = true,
    ) => admitIn(tx, changeID, userID, startInput(codingReasoning, text, personal)),
    prompt: (
      changeID: string,
      text: string,
      userID: string,
      commandId: string,
      repair = false,
      personal = true,
    ) =>
      ticketOperationQueue.run(changeID, async () => {
        if (!repair) {
          const steered = await steerActiveRun(changeID, text, userID, commandId);
          if (steered) return steered;
        }
        const humanContext = repair
          ? undefined
          : await syncHumanEditsBeforeAgentTurn(changeID, userID);
        return runDirect(changeID, () =>
          prepareBuildRun(
            database,
            changeID,
            userID,
            {
              kind: repair ? "change-repair" : "change-prompt",
              commandId,
              text,
              personal,
              ...(humanContext ? { humanContext } : {}),
            },
            buildOpts,
          ),
        );
      }),
    takeOver: (changeID: string, userID: string) =>
      ticketOperationQueue.run(changeID, async () => {
        if (closed) throw new Error("Agent controller is closed");
        const row = await requireActiveTicketWorkspace(database, changeID, runtime);
        await projectDevelopmentAuthorityIn(database.db, userID, row.projectID);
        if (row.humanControl && row.humanControl.userId !== userID)
          throw new CommandError(
            "conflict",
            `${row.humanControl.userName} currently has control of this Ticket Workspace.`,
          );
        const author = await readDeveloperAuthor(userID);
        const lease: HumanControlLease = {
          userId: userID,
          userName: author.name,
          takenOverAt: new Date().toISOString(),
        };
        const [binding] = await database.db
          .select({ grant: ticket.codingAdmission, humanControl: ticket.humanControl })
          .from(ticket)
          .where(eq(ticket.id, changeID));
        await stop.confirm(changeID, activeRuns.byChange(changeID));
        await database.db.transaction((tx) =>
          claimTakeOverIn(tx, changeID, lease, binding?.grant, binding?.humanControl ?? null),
        );
        if (row.workspaceID) models?.onControlChanged?.(row.workspaceID, userID);
        notifyActivity(changeID);
        await browser?.closeChange(changeID);
        return loadView(changeID, undefined, true, true);
      }),
    handBack: (
      changeID: string,
      userID: string,
      raw: {
        commandId?: string | undefined;
        text?: string | undefined;
        commitMessage?: string | undefined;
      } = {},
    ) =>
      ticketOperationQueue.run(changeID, async () => {
        if (closed) throw new Error("Agent controller is closed");
        const input = changeAgentHandBackInput.parse(raw);
        const row = await requireActiveTicketWorkspace(database, changeID, runtime);
        await projectDevelopmentAuthorityIn(database.db, userID, row.projectID);
        const humanContext = await syncHumanEditsBeforeAgentTurn(
          changeID,
          userID,
          input.commitMessage,
        );
        const commandId = input.commandId ?? crypto.randomUUID();
        const text =
          input.text?.trim() || "Continue implementing the approved Ticket specification.";
        return runDirect(changeID, () =>
          prepareBuildRun(
            database,
            changeID,
            userID,
            {
              kind: "change-prompt",
              commandId,
              text,
              personal: true,
              ...(humanContext ? { humanContext } : {}),
            },
            buildOpts,
          ),
        );
      }),
    rewind: (changeID: string, userID: string, raw: { messageId?: string | undefined } = {}) =>
      ticketOperationQueue.run(changeID, async () => {
        if (closed) throw new Error("Agent controller is closed");
        const input = changeAgentRewindInput.parse(raw);
        if (activeRuns.hasActiveChange(changeID))
          throw new CommandError(
            "conflict",
            "Take over or stop the active Build before rewinding to a checkpoint.",
          );
        const row = await requireActiveTicketWorkspace(database, changeID, runtime);
        await projectDevelopmentAuthorityIn(database.db, userID, row.projectID);
        if (row.humanControl && row.humanControl.userId !== userID)
          throw new CommandError(
            "conflict",
            `${row.humanControl.userName} currently has control of this Ticket Workspace.`,
          );
        const [admitted] = await database.db
          .select({ grant: ticket.codingAdmission })
          .from(ticket)
          .where(eq(ticket.id, changeID))
          .limit(1);
        if (admitted?.grant)
          throw new CommandError(
            "conflict",
            "Take over or stop the active Build before rewinding to a checkpoint.",
          );
        if (
          !row.workspaceID ||
          !row.sessionID ||
          row.sessionID.startsWith("ses_kabiro_review_") ||
          row.workspaceState !== "ready" ||
          !hub.connected(row.workspaceID)
        )
          throw new CommandError(
            "unavailable",
            "Open or wake the Ticket Workspace before rewinding to a checkpoint.",
          );
        await nativeSessions.revert(row.workspaceID, row.sessionID, input.messageId);
        if (row.branchName && row.headSHA)
          await commitCheckpointRewind(changeID, userID, {
            ...row,
            workspaceID: row.workspaceID,
            branchName: row.branchName,
            headSHA: row.headSHA,
          });
        trackBg(
          archives.snapshotTurn({
            changeID,
            runtimeAttemptID: row.workspaceID,
            sessionID: row.sessionID,
          }),
        );
        notifyActivity(changeID, row.workspaceID);
        return loadView(changeID, undefined, true, true);
      }),
    admitPromptIn: (
      tx: DbExecutor,
      changeID: string,
      userID: string,
      text: string,
      commandId: string,
    ) => admitIn(tx, changeID, userID, { kind: "change-prompt", commandId, text }),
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
          (sql, ctx) => modelController.resolveRole("build", sql, { ...ctx, personal: false }),
          models?.forge,
          changedFiles,
        ),
      ),
    stop: (changeID: string, includeNav = true) =>
      ticketOperationQueue.run(changeID, async () => {
        const [binding] = await database.db
          .select({ grant: ticket.codingAdmission, humanControl: ticket.humanControl })
          .from(ticket)
          .where(eq(ticket.id, changeID));
        await stop.confirm(changeID, activeRuns.byChange(changeID));
        await database.db.transaction(async (tx) => {
          const claimed = await tx
            .update(ticket)
            .set({ updatedAt: query`now()` })
            .where(
              and(
                eq(ticket.id, changeID),
                binding?.grant
                  ? eq(query<string>`${ticket.codingAdmission}->>'id'`, binding.grant.id)
                  : query`${ticket.codingAdmission} is null`,
                binding?.humanControl
                  ? query`${ticket.humanControl} = ${JSON.stringify(binding.humanControl)}::jsonb`
                  : isNull(ticket.humanControl),
              ),
            )
            .returning({ id: ticket.id });
          if (!claimed.length) return;
          await stop.persist(changeID, "user", tx);
        });
        notifyActivity(changeID);
        await browser?.closeChange(changeID);
        return loadView(changeID, undefined, true, includeNav);
      }),
    get: loadView,
  };
}

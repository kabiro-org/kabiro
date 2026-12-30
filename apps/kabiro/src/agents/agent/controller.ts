import { and, eq, exists, inArray, isNotNull, isNull, or, sql as query } from "drizzle-orm";
import type { createDatabase, DbExecutor } from "#db/client";
import { notifyAgentActivity, notifyChangeById } from "#db/invalidation";
import { project, ticket, verification, workspace } from "#db/schema";
import { type CodingAdmission, codingAdmissionInput } from "#domain/agent-execution";
import { type CodingReasoning, codingReasoningInput } from "#domain/models";
import { candidateReviewPermissions, candidateReviewResultInput } from "#domain/review";
import { nativeLifecycleWindowMS, substrateRepositoryCloneURL } from "#domain/runtime";
import type { ForgeClient } from "../../coding/delivery/state";
import {
  type createRuntimeController,
  NO_CHANGES_TO_COMMIT,
  prepareAndPushChangeCommit,
  type RuntimeHub,
  RuntimeParentOperationError,
  readWorkspaceGitStatus,
} from "../../coding/runtime/api";
import type { RuntimeAttempt } from "../../coding/runtime/contracts";
import { waitForRuntimeCondition } from "../../coding/runtime/demand";
import { declaredAppName, parseSpecSystemContract } from "../../coding/runtime/substrate-template";
import { projectAuthorityIn } from "../../platform/access/authority";
import { reportFailure } from "../../platform/server/failure-log";
import { recordUsageDuration } from "../../platform/usage/api";
import { CommandError } from "../../shared/command-error";
import { type ActiveRun, activeRuns } from "../active-runs";
import { createModelsController } from "../models/api";
import type { createBuildBrowserController } from "./browser-controller";
import type { AgentMessage, AgentTodoItem, AgentView } from "./contracts";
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
  if (turn?.state === "stopped" || row.codingStoppedAt) return "stopped";
  if (turn?.state === "failed" || row.deliveryError) return "failed";
  if (row.headSHA) return "committed";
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

  async function loadView(ticketID: string, turnID?: string, history = true, includeNav = true) {
    const [turn, row, live] = [
      readTurnObservation({ changeID: ticketID, ...(turnID && { turnID }) }),
      await readTicketWorkspace(database, ticketID, runtime),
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
      const [committed] = await database.db
        .update(ticket)
        .set({
          headSha: commitSHA,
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
              "Ticket Sandbox failed before OpenCode became ready",
            );
          return c.workspaceState === "ready" && hub.connected(workspaceID) ? "done" : "wait";
        },
      });
      if (!ready) throw new CommandError("unavailable", "Implementation startup was not confirmed");
      run.attemptId = workspaceID;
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
      onSettled: async (result) => {
        await recordUsageDuration(database, `turn:${run.id}`, Date.now() - startedAt).catch(
          () => {},
        );
        if (result.input?.type === "user" && !intent.userText && !intent.bootstrap) {
          intent.bootstrap = result.input.metadata?.["kabiroBootstrap"] === true;
          intent.userText = intent.bootstrap
            ? null
            : String(result.input.metadata?.["kabiroUserText"] ?? result.input.text);
          run.promptText = intent.userText ?? undefined;
        }
        if (result.state === "stopped") {
          await stop.persist(ticketID, "user");
          return;
        }
        if (result.state === "failed")
          return void (await failRun(run, ticketID, intent.isReview, result.error));
        const summary = intent.isReview
          ? await settleReviewSuccess(run)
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
      },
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
    async stop(changeID: string, includeNav = true) {
      const [binding] = await database.db
        .select({ grant: ticket.codingAdmission })
        .from(ticket)
        .where(eq(ticket.id, changeID));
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
            ),
          )
          .returning({ id: ticket.id });
        if (!claimed.length) return;
        await stop.confirm(changeID, activeRuns.byChange(changeID));
        await stop.persist(changeID, "user", tx);
      });
      notifyActivity(changeID);
      await browser?.closeChange(changeID);
      return loadView(changeID, undefined, true, includeNav);
    },
    get: loadView,
  };
}

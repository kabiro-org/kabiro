import { and, eq, exists, inArray, isNotNull, isNull, or, sql as query } from "drizzle-orm";
import type { createDatabase, DbExecutor } from "#db/client";
import { notifyAgentActivity, notifyChangeById } from "#db/invalidation";
import { ticket, verification, workspace } from "#db/schema";
import {
  type CodingAdmission,
  changeAgentHandBackInput,
  changeAgentPromptInput,
  changeAgentRewindInput,
  codingAdmissionInput,
  composeSteeringNotePrompt,
  type HumanControlLease,
} from "#domain/agent-execution";
import { type CodingReasoning, codingReasoningInput } from "#domain/models";
import { candidateReviewPermissions, candidateReviewResultInput } from "#domain/review";
import { nativeLifecycleWindowMS } from "#domain/runtime";
import type { ForgeClient } from "../../coding/delivery/state";
import {
  type createRuntimeController,
  type RuntimeHub,
  readWorkspaceGitStatus,
} from "../../coding/runtime/api";
import type { RuntimeAttempt } from "../../coding/runtime/contracts";
import { declaredAppName, parseSpecSystemContract } from "../../coding/runtime/substrate-template";
import { projectAuthorityIn, projectDevelopmentAuthorityIn } from "../../platform/access/authority";
import { reportFailure } from "../../platform/server/failure-log";
import { recordUsageDuration } from "../../platform/usage/api";
import { CommandError } from "../../shared/command-error";
import { runBounded } from "../../shared/run-bounded";
import { type ActiveRun, activeRuns, ticketOperationQueue } from "../active-runs";
import { createModelsController } from "../models/api";
import { connectOpenCodeBrowser, type createBuildBrowserController } from "./browser-controller";
import { createGitHandover, readDeveloperAuthor } from "./git-handover";
import { bounded, readableError } from "./message-projection";
import { createAttemptOpenCodeClient, createOpenCodeSessions } from "./opencode-adapter";
import {
  type BuildRunInput,
  prepareBuildRun,
  prepareBuildRunIn,
  prepareReviewRun,
} from "./prepare-run";
import { createSessionArchives } from "./session-archive";
import { createChangeAgentStop } from "./stop";
import { buildTurnObservation, changeOutcomeScope } from "./turn-observation";
import {
  createAgentView,
  isReviewSessionId,
  openCodePromptId,
  readTicketWorkspace,
  requireActiveTicketWorkspace,
  type TicketWorkspaceRow,
} from "./view";
import { createWorkspaceDispatch } from "./workspace-dispatch";

export type Database = ReturnType<typeof createDatabase>;
export type RuntimeController = {
  startPersisted(changeID: string, userID: string): Promise<RuntimeAttempt | null>;
  get?(attemptID: string): Promise<RuntimeAttempt | null>;
  observe?: ReturnType<typeof createRuntimeController>["observe"];
  processAction?: ReturnType<typeof createRuntimeController>["processAction"];
  detectEnvironmentDrift?: ReturnType<typeof createRuntimeController>["detectEnvironmentDrift"];
  rebuildWorkspace?: ReturnType<typeof createRuntimeController>["rebuildWorkspace"];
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
  const dispatchWorkspace = createWorkspaceDispatch(database, hub, nativeSessions);
  const committedListeners = new Set<(changeID: string) => void>();
  const archives = createSessionArchives(database, nativeSessions.messages);
  const loadView = createAgentView(database, hub, runtime, nativeSessions, archives);
  const {
    commitRun,
    waitForReadyTicketWorkspace,
    syncHumanEditsBeforeAgentTurn,
    commitCheckpointRewind,
  } = createGitHandover(database, hub, runtime, {
    signal: observation.signal,
    authorized: () => !closed,
    committed: (id) => {
      for (const listener of committedListeners) listener(id);
    },
    ...(models?.onControlChanged && { onControlChanged: models.onControlChanged }),
  });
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
      isReview: intent.isReview,
      ...(run.subagentModelId && { subagentModelID: run.subagentModelId }),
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

  async function executeRun(run: ActiveRun, intent: BuildIntent) {
    const ticketID = run.changeId as string;
    const signal = AbortSignal.any([observation.signal, run.abort.signal]);
    try {
      const current = await waitForReadyTicketWorkspace(ticketID, run.userId, signal);
      if (activeRuns.get(run.id) !== run)
        throw new CommandError("conflict", "Coding admission was revoked before dispatch");
      const workspaceID = current.workspaceID;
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
    result: Awaited<ReturnType<typeof nativeSessions.waitForInput>>,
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
    if (result.state === "stopped") {
      await stop.persist(ticketID, "user");
      return undefined;
    }
    if (result.state === "failed") {
      await failRun(run, ticketID, intent.isReview, result.error);
      return undefined;
    }
    const summary = intent.isReview
      ? await settleReviewSuccess(run)
      : ((await commitRun(run, workspaceID)).summary ??
        "The coding agent ended this Build turn. Source submission and independent Verification are separate steps; Delivery still requires approval.");
    activeRuns.finish(run.id, {
      scope: changeOutcomeScope(ticketID),
      observation: buildTurnObservation(run, "completed", summary),
    });
    const snapshot = archives.snapshotTurn({
      changeID: ticketID,
      turnID: run.id,
      runtimeAttemptID: workspaceID,
      sessionID: intent.sessionID,
      promptInputs: new Map([
        [intent.promptID, intent.bootstrap ? null : intent.userText],
        ...(run.pendingSteers ?? []).map((s): [string, string | null] => [s.id, s.text]),
      ]),
    });
    trackBg(snapshot);
    return { snapshot };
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
    let settledSnapshot: Promise<void> | undefined;
    const execution = await nativeSessions.execute(workspaceID, intent.sessionID, intent.promptID, {
      signal,
      ...(dispatch && { dispatch }),
      onNotify: () =>
        void notifyObservation(run, workspaceID).catch(reportFailure("Coding observation")),
      release: () => clearAdmission(run),
      onError: (cause) => failRun(run, ticketID, intent.isReview, cause),
      onObservationError: reportFailure("Coding observation is unavailable"),
      onSettled: (result) =>
        ticketOperationQueue.run(ticketID, async () => {
          const settled = await settleObservationResult(
            run,
            intent,
            workspaceID,
            startedAt,
            result,
          );
          settledSnapshot = settled?.snapshot;
        }),
    });
    await execution.done;
    // Wait for transcript archive + admission clear (release) before checking drift and rebuilding
    // so rebuildWorkspace never races with ticket.codingAdmission still set.
    if (
      settledSnapshot &&
      !closed &&
      !intent.isReview &&
      runtime.detectEnvironmentDrift &&
      runtime.rebuildWorkspace
    ) {
      const snap = settledSnapshot;
      trackBg(
        snap.then(async () => {
          if (closed) return;
          const drift = await runtime.detectEnvironmentDrift?.(workspaceID).catch(() => null);
          if (!drift?.drifted) return;
          await runtime
            .rebuildWorkspace?.(run.userId, workspaceID, { force: true })
            .catch(reportFailure("Post-turn workspace environment rebuild"));
        }),
      );
    }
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
    const row = await readTicketWorkspace(database, run.changeId as string, runtime, {
      includeRuntimeState: true,
    });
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
    const row = await requireActiveTicketWorkspace(database, binding.id, runtime, {
      includeRuntimeState: true,
    });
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
    const promptID = openCodePromptId(admitted.id);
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
    const promptID = openCodePromptId(parsed.commandId);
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
      await runBounded(rows, 8, async (row) => {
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
      });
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
        const author = await readDeveloperAuthor(database.db, userID);
        const lease: HumanControlLease = {
          userId: userID,
          userName: author.name,
          takenOverAt: new Date().toISOString(),
        };
        await stop.confirm(changeID, activeRuns.byChange(changeID));
        await database.db.transaction((tx) =>
          claimTakeOverIn(tx, changeID, lease, row.codingAdmission, row.humanControl),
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
        const row = await requireActiveTicketWorkspace(database, changeID, runtime, {
          includeRuntimeState: true,
        });
        await projectDevelopmentAuthorityIn(database.db, userID, row.projectID);
        if (row.humanControl && row.humanControl.userId !== userID)
          throw new CommandError(
            "conflict",
            `${row.humanControl.userName} currently has control of this Ticket Workspace.`,
          );
        if (row.codingAdmission)
          throw new CommandError(
            "conflict",
            "Take over or stop the active Build before rewinding to a checkpoint.",
          );
        if (
          !row.workspaceID ||
          !row.sessionID ||
          isReviewSessionId(row.sessionID) ||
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
        const binding = await readTicketWorkspace(database, changeID);
        await stop.confirm(changeID, activeRuns.byChange(changeID));
        await database.db.transaction(async (tx) => {
          const claimed = await tx
            .update(ticket)
            .set({ updatedAt: query`now()` })
            .where(
              and(
                eq(ticket.id, changeID),
                binding?.codingAdmission
                  ? eq(query<string>`${ticket.codingAdmission}->>'id'`, binding.codingAdmission.id)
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

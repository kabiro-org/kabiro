import {
  and,
  asc,
  eq,
  exists,
  sql as expression,
  inArray,
  isNotNull,
  isNull,
  ne,
  not,
  notExists,
} from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";
import { drizzleTransaction } from "#db/client";
import { notifyChangeById } from "#db/invalidation";
import { agentTurn, candidateReview, change as changeTable, runtimeAttempt } from "#db/schema";
import { candidateReviewPermissions } from "#domain/review";
import { nativeLifecycleWindowMS } from "#domain/runtime";
import { personalGitStatus } from "#domain/workspace";
import type { RuntimeHub } from "../../coding/runtime/api";
import { CommandError } from "../../shared/command-error";
import { createAgentCandidates } from "./candidate-agent";
import {
  type AgentActivity,
  type AgentAdmission,
  type AgentBrowser,
  type AgentCandidates,
  type AgentSessionArchives,
  type AgentTurnStore,
  type AgentUsageJournal,
  awaitConfiguredModel,
  awaitReadyChange,
  confirmNativeSession,
  type Database,
  type ExecuteTurn,
  type MonitorTurn,
  markSessionFailedIn,
  type ReconcileStop,
  type RenewExecution,
  type RuntimeController,
  readAgentRow,
  readCurrentChange,
  recordNativeSkillLoads,
  withExecutionRenewal,
} from "./controller-types";
import { bounded, readableError } from "./native-errors";
import {
  createOpenCodeClient,
  ensureOpenCodeMessageBoundary,
  isOpenCodeObservationTransportError,
  observeOpenCodeWork,
  promptRecordedOpenCodeInput,
  readOpenCodeInputMessages,
  readOpenCodeWorkspace,
} from "./opencode-adapter";
import { createChangeAgentTransport } from "./transport";
import {
  type AgentIntent,
  assertOpenCodeSessionMatches,
  type CurrentChange,
  classifyAgentTurn,
  prepareOpenCodeTurnSession,
} from "./turn-lifecycle";
import type { AgentTurnRecord } from "./turn-record";

export type AgentDispatchDeps = {
  database: Database;
  hub: RuntimeHub;
  runtime: RuntimeController;
  browser: AgentBrowser | undefined;
  turns: AgentTurnStore;
  admission: AgentAdmission;
  usageJournal: AgentUsageJournal;
  archives: AgentSessionArchives;
  candidates?: AgentCandidates;
  activity: AgentActivity;
  renewExecution: RenewExecution;
  reconcileStop: ReconcileStop;
  monitor: MonitorTurn;
  isMonitoring(turnID: string): boolean;
};

type RecoveryContext = {
  owned: AgentTurnRecord;
  intent: AgentIntent;
  changeID: string;
  turnID: string;
  ownerToken: string;
};

export function createAgentDispatcher(deps: AgentDispatchDeps) {
  const {
    database,
    hub,
    runtime,
    browser,
    turns,
    admission,
    usageJournal,
    archives,
    activity,
    renewExecution,
    reconcileStop,
    monitor,
    isMonitoring,
  } = deps;
  const candidates = deps.candidates ?? createAgentCandidates(database, hub, activity.isClosed);
  const starters = new Set<string>();
  const recovering = new Set<string>();
  const installedSkillDigests = new Map<string, string>();
  const capacityRetries = new Map<
    string,
    { timer?: ReturnType<typeof setTimeout> | undefined; attempts: number }
  >();
  const unsubscribeHub =
    typeof hub.onConnectivityChange === "function"
      ? hub.onConnectivityChange((attemptID, event) => {
          if (event === "disconnected" || event === "connected") {
            installedSkillDigests.delete(attemptID);
          }
        })
      : undefined;

  function clearCapacityRetry(turnID: string) {
    const entry = capacityRetries.get(turnID);
    if (entry?.timer !== undefined) clearTimeout(entry.timer);
    capacityRetries.delete(turnID);
  }

  function scheduleCapacityRetry(turnID: string) {
    const existing = capacityRetries.get(turnID);
    if (activity.isClosed() || existing?.timer !== undefined) return;
    const attempts = (existing?.attempts ?? 0) + 1;
    const timer = setTimeout(
      () => {
        const current = capacityRetries.get(turnID);
        if (current) current.timer = undefined;
        if (!activity.isClosed()) activity.run(execute(turnID));
      },
      Math.min(5_000 * attempts, 15_000),
    );
    timer.unref?.();
    capacityRetries.set(turnID, { timer, attempts });
  }

  activity.signal.addEventListener(
    "abort",
    () => {
      unsubscribeHub?.();
      installedSkillDigests.clear();
      for (const { timer } of capacityRetries.values()) {
        if (timer !== undefined) clearTimeout(timer);
      }
      capacityRetries.clear();
    },
    { once: true },
  );

  async function readAttemptComputeWait(attemptID: string) {
    const [row] = await database.db
      .select({
        state: runtimeAttempt.state,
        reason: expression<string | null>`${runtimeAttempt.meta}->>'computeWaitReason'`,
      })
      .from(runtimeAttempt)
      .where(
        and(
          eq(runtimeAttempt.id, attemptID),
          expression`(${runtimeAttempt.meta}->>'computeWaitReason') IS NOT NULL`,
        ),
      );
    return row ?? null;
  }

  async function releaseForComputeWait(turnID: string, ownerToken: string, reason: string) {
    await turns.releasePending(turnID, ownerToken);
    if (reason === "compute-capacity") scheduleCapacityRetry(turnID);
    else clearCapacityRetry(turnID);
    return null;
  }

  async function installNativeSkills(attemptID: string, intent: AgentIntent) {
    const manifest = intent.skillManifest;
    if (manifest.files.length === 0) return;
    if (
      installedSkillDigests.get(attemptID) === manifest.digest &&
      (typeof hub.ready !== "function" || hub.ready(attemptID))
    ) {
      return;
    }
    try {
      await hub.parentOperation(attemptID, {
        operationId: `${attemptID}-skills-${manifest.digest}`,
        action: "skills-install",
        data: JSON.stringify(manifest),
      });
      installedSkillDigests.set(attemptID, manifest.digest);
    } catch (cause) {
      installedSkillDigests.delete(attemptID);
      throw cause;
    }
  }

  async function prepareReviewApps(
    attemptID: string,
    current: CurrentChange,
    candidate: string,
    turnSignal: AbortSignal,
  ) {
    const apps = current.declaredApps;
    const advertised = hub.appChannels(attemptID);
    if (apps.length !== advertised.length || apps.some((app) => !advertised.includes(app))) {
      throw new CommandError("unavailable", "Review declared Apps are not connected");
    }
    if (!apps.length) return;
    if (!runtime.processAction) {
      throw new CommandError("unavailable", "Review App preparation is not configured");
    }
    const status = await hub.parentOperation(attemptID, {
      operationId: crypto.randomUUID(),
      action: "workspace-git",
      data: JSON.stringify({ action: "status", branch: current.branchName }),
    });
    const checkout = personalGitStatus.parse(JSON.parse(status.data ?? "null"));
    if (
      checkout.head !== candidate ||
      checkout.branch !== current.branchName ||
      checkout.files.length
    ) {
      throw new CommandError("conflict", "Review App needs the clean submitted candidate");
    }
    const signal = AbortSignal.any([turnSignal, AbortSignal.timeout(nativeLifecycleWindowMS)]);
    const runAction = runtime.processAction;
    await Promise.all(
      apps.map((app) => runAction(attemptID, app, "restart", { waitForReady: true, signal })),
    );
  }

  function prepareTurnSession(
    turnID: string,
    ownerToken: string,
    changeID: string,
    attemptID: string,
    userID: string,
    intent: AgentIntent,
    isReview: boolean,
  ): Promise<boolean> {
    return database.client.begin(async (sql) => {
      const db = drizzleTransaction(sql);
      const [active] = await db
        .update(agentTurn)
        .set({
          codingRuntimeAttemptId: expression`CASE WHEN ${agentTurn.codingPromptId} IS NOT NULL AND ${agentTurn.codingRuntimeAttemptId} IS NULL THEN ${attemptID}::uuid ELSE ${agentTurn.codingRuntimeAttemptId} END`,
        })
        .where(
          and(
            eq(agentTurn.id, turnID),
            eq(agentTurn.state, "pending"),
            eq(agentTurn.ownerToken, ownerToken),
          ),
        )
        .returning({ id: agentTurn.id });
      if (!active) return false;
      const implSessionID = isReview ? null : intent.sessionID;
      await db
        .update(changeTable)
        .set({
          sessionRuntimeAttemptId: attemptID,
          sessionCreatedBy: expression`COALESCE(${changeTable.sessionCreatedBy}, ${userID}::uuid)`,
          opencodeSessionId: intent.sessionID,
          sessionState: "starting",
          sessionActiveTurnId: turnID,
          sessionUpdatedAt: expression`now()`,
          meta: expression`${changeTable.meta} || jsonb_build_object(
            'sessionCreatedAt', COALESCE(${changeTable.meta}->>'sessionCreatedAt', now()::text),
            'sessionImplementationSessionId', COALESCE(${implSessionID}::text, ${changeTable.meta}->>'sessionImplementationSessionId', ${changeTable.opencodeSessionId}),
            'sessionImplementationSessionConfirmedAt', COALESCE(${changeTable.meta}->>'sessionImplementationSessionConfirmedAt',
              CASE WHEN (${changeTable.meta}->>'sessionImplementationSessionId') IS NULL THEN ${changeTable.meta}->>'sessionNativeSessionConfirmedAt' END),
            'sessionNativeSessionConfirmedAt', CASE WHEN ${changeTable.opencodeSessionId} IS NOT DISTINCT FROM ${intent.sessionID}::text
              THEN ${changeTable.meta}->>'sessionNativeSessionConfirmedAt' END,
            'sessionActiveInboxId', NULL::text,
            'sessionLastError', NULL::text
          )`,
        })
        .where(eq(changeTable.id, changeID));
      await notifyChangeById(sql, changeID);
      return true;
    });
  }

  async function settleDispatchFailure(
    turnID: string,
    owned: AgentTurnRecord | null,
    flags: { dispatched: boolean; promptSubmitted: boolean; startupRejected: boolean },
    cause: unknown,
  ) {
    if (activity.isClosed() || !owned?.ownerToken || !("changeId" in owned.command)) return;
    const changeID = owned.command.changeId;
    const summary = bounded(readableError(cause), 2_000);
    const markFailedIn = (sql: Parameters<typeof markSessionFailedIn>[0]) =>
      markSessionFailedIn(
        sql,
        changeID,
        summary,
        and(
          eq(changeTable.id, changeID),
          eq(changeTable.sessionActiveTurnId, turnID),
          inArray(changeTable.sessionState, ["starting", "working"]),
        ),
        true,
      );
    const changed = flags.dispatched
      ? await turns.settle(turnID, owned.ownerToken, "failed", summary, undefined, markFailedIn)
      : (await turns.failPending(turnID, owned.ownerToken, summary, markFailedIn)) ||
        (await turns.settle(turnID, owned.ownerToken, "failed", summary, undefined, markFailedIn));
    if (
      !changed ||
      flags.promptSubmitted ||
      owned.authority.mode !== "build" ||
      !owned.authority.review
    ) {
      return;
    }
    const superseding = alias(candidateReview, "superseding_review");
    await database.db
      .update(candidateReview)
      .set({ state: "incomplete", completedAt: expression`now()` })
      .from(changeTable)
      .where(
        and(
          eq(candidateReview.id, owned.authority.review.reviewId),
          eq(candidateReview.turnId, turnID),
          eq(candidateReview.changeId, changeTable.id),
          eq(changeTable.id, changeID),
          inArray(candidateReview.state, ["pending", "running"]),
          isNull(candidateReview.result),
          isNull(candidateReview.completedAt),
          isNull(changeTable.cancelRequestedAt),
          inArray(changeTable.state, ["starting", "active", "failed"]),
          notExists(
            database.db
              .select({ id: superseding.id })
              .from(superseding)
              .where(eq(superseding.supersedesId, candidateReview.id)),
          ),
        ),
      );
  }

  async function ensureRuntimeStarted(
    changeID: string,
    userID: string,
    initial: CurrentChange,
    flags: { startupRejected: boolean },
  ) {
    if (initial.runtimeAttemptID && initial.runtimeState === "ready") {
      return { current: initial, capacityWaiting: false };
    }
    try {
      await runtime.startPersisted(changeID, userID);
      return { current: await readCurrentChange(database, changeID), capacityWaiting: false };
    } catch (cause) {
      if (cause instanceof CommandError && cause.code === "unavailable") {
        const updated = await readCurrentChange(database, changeID);
        const wait = updated.runtimeAttemptID
          ? await readAttemptComputeWait(updated.runtimeAttemptID)
          : null;
        if (wait?.state === "starting" && wait.reason === "compute-capacity") {
          return { current: updated, capacityWaiting: true };
        }
      }
      flags.startupRejected = true;
      throw cause;
    }
  }

  async function prepareRuntimeAttempt(
    changeID: string,
    userID: string,
    turnID: string,
    ownerToken: string,
    intent: AgentIntent,
    isReview: boolean,
    flags: { startupRejected: boolean },
    turnSignal: AbortSignal,
  ) {
    turnSignal.throwIfAborted();
    const initial = await readCurrentChange(database, changeID);
    if (initial.changeState === "starting" && !initial.runtimeAttemptID) {
      await turns.releasePending(turnID, ownerToken);
      clearCapacityRetry(turnID);
      return null;
    }
    if (intent.attemptID && intent.attemptID !== initial.runtimeAttemptID) {
      throw new Error("The recorded runtime generation changed before Build dispatch");
    }
    const { current, capacityWaiting } = await ensureRuntimeStarted(
      changeID,
      userID,
      initial,
      flags,
    );
    turnSignal.throwIfAborted();
    if (!current.runtimeAttemptID) throw new Error("Ticket Sandbox was not created");
    const attemptID = current.runtimeAttemptID;
    if (
      !(await prepareTurnSession(turnID, ownerToken, changeID, attemptID, userID, intent, isReview))
    ) {
      clearCapacityRetry(turnID);
      return null;
    }
    if (capacityWaiting) return releaseForComputeWait(turnID, ownerToken, "compute-capacity");
    const wait = await readAttemptComputeWait(attemptID);
    if (wait?.reason) return releaseForComputeWait(turnID, ownerToken, wait.reason);
    clearCapacityRetry(turnID);
    return { attemptID, current };
  }

  async function submitPromptForTurn(
    owned: AgentTurnRecord,
    ownerToken: string,
    changeID: string,
    userID: string,
    attemptID: string,
    current: CurrentChange,
    intent: AgentIntent,
    flags: { dispatched: boolean; promptSubmitted: boolean },
    turnSignal: AbortSignal,
  ) {
    const turnID = owned.id;
    if (owned.authority.mode !== "build") return;
    const { skillRevisionIds, review: reviewAuthority, modelId } = owned.authority;
    const readyChange = await awaitReadyChange(
      database,
      changeID,
      turnID,
      attemptID,
      () => activity.isClosed() || turnSignal.aborted,
      hub,
      turnSignal,
    );
    turnSignal.throwIfAborted();
    const client = createOpenCodeClient(
      createChangeAgentTransport(database, hub, readyChange.runtimeAttemptID, turnID, ownerToken),
    );
    const [{ location }] = await Promise.all([
      awaitConfiguredModel(
        client,
        modelId,
        async () => !activity.isClosed() && !turnSignal.aborted,
      ).then(() => readOpenCodeWorkspace(client)),
      reviewAuthority ? Promise.resolve() : installNativeSkills(attemptID, intent),
    ]);
    if (!(await turns.beginDispatch(turnID, ownerToken))) {
      throw new CommandError("conflict", "Build authority changed before dispatch");
    }
    flags.dispatched = true;
    if (reviewAuthority) {
      await prepareReviewApps(attemptID, current, reviewAuthority.commitSha, turnSignal);
    }
    const permissions = reviewAuthority
      ? [
          ...candidateReviewPermissions,
          { action: "question", resource: "*", effect: "deny" as const },
        ]
      : [
          { action: "*", resource: "*", effect: "allow" as const },
          { action: "skill", resource: "*", effect: "deny" as const },
          ...skillRevisionIds.map((id) => ({
            action: "skill",
            resource: `kabiro-${id}`,
            effect: "allow" as const,
          })),
          { action: "question", resource: "*", effect: "deny" as const },
        ];
    const session = intent.bootstrap
      ? await client.session.create({
          id: intent.sessionID,
          title: intent.title,
          location,
          model: { providerID: "kabiro", id: modelId },
          permissions,
        })
      : await client.session.get({ sessionID: intent.sessionID });
    assertOpenCodeSessionMatches(
      session,
      { sessionID: intent.sessionID, directory: location.directory, modelID: modelId },
      "The retained OpenCode session does not match its recorded configuration",
    );
    await prepareOpenCodeTurnSession({
      client,
      intent,
      browser,
      turnID,
      ownerToken,
      isReview: Boolean(reviewAuthority),
      confirmSession: () =>
        confirmNativeSession(database, changeID, turnID, attemptID, intent.sessionID),
      afterConfirm: async () => {
        await Promise.all([
          ensureOpenCodeMessageBoundary(client, intent.sessionID, session),
          usageJournal.prepare(turnID, client, intent.sessionID),
        ]);
      },
    });
    flags.promptSubmitted = true;
    const inbox = await promptRecordedOpenCodeInput(client, intent, true);
    if (inbox.id !== intent.promptID) throw new Error("OpenCode returned another prompt identity");
    const running = await turns.markRunning(turnID, ownerToken, async (sql) => {
      const db = drizzleTransaction(sql);
      const [row] = await db
        .update(changeTable)
        .set({
          sessionState: "working",
          meta: expression`${changeTable.meta} || jsonb_build_object(
            'sessionActiveInboxId', ${intent.promptID}::text,
            'sessionLastError', NULL::text
          )`,
          sessionUpdatedAt: expression`now()`,
        })
        .where(
          and(
            eq(changeTable.id, changeID),
            eq(changeTable.sessionState, "starting"),
            eq(changeTable.sessionActiveTurnId, turnID),
          ),
        )
        .returning({ id: changeTable.id });
      if (!row) {
        throw new CommandError("conflict", "Build ownership changed before recording dispatch");
      }
      if (reviewAuthority?.reviewId) {
        await db
          .update(candidateReview)
          .set({ state: "running" })
          .where(
            and(
              eq(candidateReview.id, reviewAuthority.reviewId),
              eq(candidateReview.turnId, turnID),
              eq(candidateReview.state, "pending"),
            ),
          );
      }
      await notifyChangeById(sql, changeID);
    });
    if (!running) {
      throw new CommandError("conflict", "Build authority changed after prompt acceptance");
    }
    await monitor(changeID, userID, owned.id, ownerToken, {
      promptID: intent.promptID,
      sessionID: intent.sessionID,
    });
  }

  const execute: ExecuteTurn = async (turnID: string) => {
    if (activity.isClosed() || starters.has(turnID)) return;
    starters.add(turnID);
    const flags = { dispatched: false, promptSubmitted: false, startupRejected: false };
    let owned: AgentTurnRecord | null = null;
    try {
      owned = await turns.claimPending(turnID);
      if (
        !owned?.ownerToken ||
        owned.authority.mode !== "build" ||
        !("changeId" in owned.command)
      ) {
        clearCapacityRetry(turnID);
        return;
      }
      const { ownerToken } = owned;
      const { createdBy: userID, changeId: changeID } = owned.command;
      const intent = await admission.intent(turnID);
      const isReview = Boolean(owned.authority.review);
      const turnRecord = owned;
      await withExecutionRenewal(
        activity,
        renewExecution,
        turnID,
        ownerToken,
        async (turnSignal) => {
          const ready = await prepareRuntimeAttempt(
            changeID,
            userID,
            turnID,
            ownerToken,
            intent,
            isReview,
            flags,
            turnSignal,
          );
          if (!ready) return;
          await submitPromptForTurn(
            turnRecord,
            ownerToken,
            changeID,
            userID,
            ready.attemptID,
            ready.current,
            intent,
            flags,
            turnSignal,
          );
        },
      );
    } catch (cause) {
      clearCapacityRetry(turnID);
      await settleDispatchFailure(turnID, owned, flags, cause);
    } finally {
      await browser?.closeTurn(turnID);
      starters.delete(turnID);
    }
  };

  async function restoreWorkingSession(ctx: RecoveryContext, attemptID: string): Promise<boolean> {
    const liveTurn = database.db
      .select({ id: agentTurn.id })
      .from(agentTurn)
      .where(
        and(
          eq(agentTurn.id, ctx.turnID),
          eq(agentTurn.state, "running"),
          eq(agentTurn.ownerToken, ctx.ownerToken),
        ),
      );
    const rows = await database.db
      .update(changeTable)
      .set({
        sessionState: "working",
        meta: expression`${changeTable.meta} || jsonb_build_object('sessionActiveInboxId', ${ctx.intent.promptID}::text, 'sessionLastError', NULL::text)`,
        sessionUpdatedAt: expression`now()`,
      })
      .where(
        and(
          eq(changeTable.id, ctx.changeID),
          eq(changeTable.sessionActiveTurnId, ctx.turnID),
          ne(changeTable.sessionState, "stopped"),
          eq(changeTable.opencodeSessionId, ctx.intent.sessionID),
          eq(changeTable.sessionRuntimeAttemptId, attemptID),
          exists(liveTurn),
        ),
      )
      .returning({ id: changeTable.id });
    if (rows.length === 1) await notifyChangeById(database.db, ctx.changeID);
    return rows.length === 1;
  }

  async function reconcileObserved(
    ctx: RecoveryContext,
    attemptID: string,
    client: ReturnType<typeof createOpenCodeClient>,
    work: Awaited<ReturnType<typeof observeOpenCodeWork>>,
    messages: Awaited<ReturnType<typeof readOpenCodeInputMessages>>,
    state: { queueWakeRequested: boolean },
  ): Promise<"continue" | "sleep" | "done"> {
    const { owned, intent, changeID, turnID, ownerToken } = ctx;
    await recordNativeSkillLoads(
      database,
      turns,
      turnID,
      ownerToken,
      intent.promptID,
      messages.data,
    );
    const input = messages.data.find((m) => m.type === "user" && m.id === intent.promptID);
    if (!input) {
      await ensureOpenCodeMessageBoundary(client, intent.sessionID);
      await usageJournal.prepare(turnID, client, intent.sessionID);
      const admitted = await promptRecordedOpenCodeInput(client, intent, false);
      if (admitted.state === "queued" && !state.queueWakeRequested) {
        await promptRecordedOpenCodeInput(client, intent, true);
        state.queueWakeRequested = true;
        return "continue";
      }
      return "sleep";
    }
    if (input.type !== "user" || input.text !== intent.text) {
      throw new Error(
        "The recorded OpenCode input is not identifiable in message history; no execution was repeated",
      );
    }
    if (
      classifyAgentTurn(messages.data, intent.promptID, work.running).state === "pending" &&
      !work.running
    ) {
      throw new Error(
        "Recorded OpenCode input is retained, but no running or completed outcome can be established; no inference was repeated",
      );
    }
    if (await restoreWorkingSession(ctx, attemptID)) {
      await monitor(changeID, owned.command.createdBy, turnID, ownerToken);
    }
    return "done";
  }

  async function readyAttemptForRecovery(ctx: RecoveryContext, lastObservedAt: number) {
    const [session, current] = await Promise.all([
      readAgentRow(database, ctx.changeID),
      readCurrentChange(database, ctx.changeID),
    ]);
    if (
      !session ||
      session.activeTurnID !== ctx.turnID ||
      session.state === "stopped" ||
      session.sessionID !== ctx.intent.sessionID ||
      !ctx.intent.attemptID ||
      session.runtimeAttemptID !== ctx.intent.attemptID ||
      current.runtimeAttemptID !== ctx.intent.attemptID
    ) {
      throw new Error("Recorded OpenCode work no longer owns this session and runtime generation");
    }
    if (["failed", "stopped"].includes(current.runtimeState ?? "")) {
      throw new Error("Recorded OpenCode runtime is no longer running");
    }
    if (performance.now() - lastObservedAt >= nativeLifecycleWindowMS) {
      throw new Error(
        "OpenCode execution could not be observed within the recovery window. Send a new message to retry.",
      );
    }
    return current.runtimeState === "ready" && hub.connected(ctx.intent.attemptID)
      ? ctx.intent.attemptID
      : null;
  }

  async function runRecoveryLoop(ctx: RecoveryContext, turnSignal: AbortSignal) {
    const state = { queueWakeRequested: false };
    let lastObservedAt = performance.now();
    while (!activity.isClosed() && !turnSignal.aborted) {
      const attemptID = await readyAttemptForRecovery(ctx, lastObservedAt);
      if (!attemptID) {
        await Bun.sleep(1_000);
        continue;
      }
      if (ctx.owned.authority.mode !== "build") return;
      const client = createOpenCodeClient(
        createChangeAgentTransport(database, hub, attemptID, ctx.turnID, ctx.ownerToken),
      );
      try {
        const { location } = await readOpenCodeWorkspace(client);
        const signal = AbortSignal.any([turnSignal, AbortSignal.timeout(5_000)]);
        const retained = await client.session.get({ sessionID: ctx.intent.sessionID }, { signal });
        assertOpenCodeSessionMatches(
          retained,
          {
            sessionID: ctx.intent.sessionID,
            directory: location.directory,
            modelID: ctx.owned.authority.modelId,
          },
          "Recovered OpenCode session does not match its recorded configuration",
        );
        await prepareOpenCodeTurnSession({
          client,
          intent: ctx.intent,
          browser,
          turnID: ctx.turnID,
          ownerToken: ctx.ownerToken,
          isReview: Boolean(ctx.owned.authority.review),
          confirmSession: () =>
            confirmNativeSession(
              database,
              ctx.changeID,
              ctx.turnID,
              attemptID,
              ctx.intent.sessionID,
            ),
          afterConfirm: () => usageJournal.drain(ctx.turnID, client, ctx.intent.sessionID),
        });
        const [work, messages] = await Promise.all([
          observeOpenCodeWork(client, ctx.intent.sessionID),
          readOpenCodeInputMessages(
            client,
            ctx.intent.sessionID,
            ctx.intent.promptID,
            AbortSignal.any([turnSignal, AbortSignal.timeout(5_000)]),
          ),
        ]);
        lastObservedAt = performance.now();
        const step = await reconcileObserved(ctx, attemptID, client, work, messages, state);
        if (step === "done") return;
        if (step === "sleep") await Bun.sleep(1_000);
      } catch (cause) {
        if (turnSignal.aborted || !isOpenCodeObservationTransportError(cause)) throw cause;
        await Bun.sleep(1_000);
      }
    }
  }

  async function recoverExternal(turnID: string) {
    if (
      activity.isClosed() ||
      recovering.has(turnID) ||
      isMonitoring(turnID) ||
      starters.has(turnID)
    )
      return;
    recovering.add(turnID);
    let owned: AgentTurnRecord | null = null;
    try {
      owned = await turns.claimExternalRecovery(turnID);
      if (
        !owned?.ownerToken ||
        owned.authority.mode !== "build" ||
        !("changeId" in owned.command)
      ) {
        return;
      }
      const intent = await admission.intent(turnID);
      const ctx: RecoveryContext = {
        owned,
        intent,
        changeID: owned.command.changeId,
        turnID,
        ownerToken: owned.ownerToken,
      };
      await withExecutionRenewal(activity, renewExecution, turnID, owned.ownerToken, (turnSignal) =>
        runRecoveryLoop(ctx, turnSignal),
      );
    } catch (cause) {
      if (!activity.isClosed() && owned?.ownerToken && "changeId" in owned.command) {
        const changeID = owned.command.changeId;
        const summary = bounded(readableError(cause), 2_000);
        await turns.settle(turnID, owned.ownerToken, "failed", summary, undefined, (sql) =>
          markSessionFailedIn(
            sql,
            changeID,
            summary,
            and(
              eq(changeTable.id, changeID),
              eq(changeTable.sessionActiveTurnId, turnID),
              ne(changeTable.sessionState, "stopped"),
            ),
            true,
          ),
        );
      }
    } finally {
      await browser?.closeTurn(turnID);
      recovering.delete(turnID);
    }
  }

  return {
    execute,
    isStarting: (turnID: string) => starters.has(turnID),

    async recover() {
      if (activity.isClosed()) return;
      activity.run(archives.savePending());
      const [liveTurns, uncommitted, stopped] = await Promise.all([
        database.db
          .select({ id: agentTurn.id, state: agentTurn.state })
          .from(agentTurn)
          .where(
            and(
              isNotNull(agentTurn.changeId),
              inArray(agentTurn.state, ["pending", "dispatching", "running"]),
            ),
          )
          .orderBy(asc(agentTurn.createdAt)),
        database.db
          .select({ id: agentTurn.id })
          .from(changeTable)
          .innerJoin(agentTurn, eq(agentTurn.id, changeTable.sessionActiveTurnId))
          .where(
            and(
              inArray(changeTable.state, ["starting", "active"]),
              eq(changeTable.sessionState, "waiting"),
              not(changeTable.sessionStopPending),
              eq(agentTurn.changeId, changeTable.id),
              eq(agentTurn.state, "completed"),
              expression`(${agentTurn.authority}->'review') IS NULL`,
              expression`(${agentTurn.meta}->>'committedSha') IS NULL`,
              expression`(${agentTurn.meta}->>'emptyCommitSummary') IS NULL`,
            ),
          )
          .orderBy(asc(agentTurn.createdAt)),
        database.db
          .select({ changeID: changeTable.id })
          .from(changeTable)
          .where(eq(changeTable.sessionStopPending, true)),
      ]);
      for (const turn of liveTurns) {
        activity.run(turn.state === "pending" ? execute(turn.id) : recoverExternal(turn.id));
      }
      for (const turn of uncommitted) activity.run(candidates.commitTurn(turn.id));
      for (const session of stopped) activity.run(reconcileStop(session.changeID));
    },

    recoverRuntimeWork(attemptID: string) {
      activity.run(archives.savePending());
      const work = database.db
        .select({ changeID: changeTable.id })
        .from(changeTable)
        .where(
          and(
            eq(changeTable.sessionRuntimeAttemptId, attemptID),
            eq(changeTable.sessionStopPending, true),
          ),
        )
        .then((stopped) => Promise.all(stopped.map((s) => reconcileStop(s.changeID, true))))
        .then(() => {});
      activity.run(work);
      return work;
    },

    async dispatchRuntimePending(attemptID: string) {
      const pending = await database.db
        .select({ id: agentTurn.id })
        .from(agentTurn)
        .where(
          and(
            isNotNull(agentTurn.codingPromptId),
            eq(agentTurn.codingRuntimeAttemptId, attemptID),
            eq(agentTurn.state, "pending"),
          ),
        );
      for (const turn of pending) activity.run(execute(turn.id));
    },

    async recoverRetainedStops(): Promise<boolean> {
      if (activity.isClosed()) return false;
      const stopped = await database.db
        .select({ changeID: changeTable.id })
        .from(changeTable)
        .where(eq(changeTable.sessionStopPending, true));
      for (const session of stopped) activity.run(reconcileStop(session.changeID));
      return stopped.length > 0;
    },

    async dispatchReadyPending(): Promise<boolean> {
      if (activity.isClosed()) return false;
      const pending = await database.client<Array<{ id: string }>>`
        SELECT turn.id FROM kabiro.agent_turn turn
        LEFT JOIN kabiro.runtime_attempt attempt ON attempt.id=turn.coding_runtime_attempt_id
        WHERE turn.state='pending' AND turn.coding_prompt_id IS NOT NULL AND (
          attempt.state='ready'
          OR (turn.coding_runtime_attempt_id IS NULL AND EXISTS(
            SELECT 1 FROM kabiro.change change
            JOIN kabiro.runtime_attempt prepared ON prepared.id=change.runtime_attempt_id
              AND prepared.change_id=change.id AND prepared.project_id=change.project_id
            WHERE change.id=turn.change_id AND prepared.state IN ('ready','paused','stopped')
          )))
          AND (turn.owner_token IS NULL OR turn.owner_expires_at<=clock_timestamp())
        ORDER BY turn.created_at LIMIT 16`;
      for (const turn of pending) activity.run(execute(turn.id));
      return pending.length > 0;
    },
  };
}

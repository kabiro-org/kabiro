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
  notExists,
} from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";
import { notifyChangeById } from "#db/invalidation";
import { agentTurn, candidateReview, change as changeTable, runtimeAttempt } from "#db/schema";
import { candidateReviewPermissions } from "#domain/review";
import { nativeLifecycleWindowMS } from "#domain/runtime";
import { type RuntimeHub, readWorkspaceGitStatus } from "../../coding/runtime/api";
import { CommandError } from "../../shared/command-error";
import { assertObservationWindow, runOpenCodeObservationLoop } from "./controller-monitor";
import {
  type AgentActivity,
  type AgentAdmission,
  type AgentBrowser,
  type AgentCandidates,
  type AgentTurnStore,
  type AgentUsageJournal,
  awaitReadyChange,
  bounded,
  type Database,
  type ExecuteTurn,
  type MonitorTurn,
  markSessionFailedIn,
  type RuntimeController,
  readableError,
  readAgentRow,
  readCurrentChange,
  recordNativeSkillLoads,
} from "./controller-types";
import {
  awaitOpenCodeModel,
  createAttemptOpenCodeClient,
  isOpenCodeObservationTransportError,
  observeOpenCodeWork,
  promptRecordedOpenCodeInput,
  readOpenCodeInputMessages,
  readOpenCodeWorkspace,
} from "./opencode-adapter";
import {
  type AgentIntent,
  type CurrentChange,
  classifyAgentTurn,
  prepareOpenCodeTurnSession,
} from "./turn-lifecycle";
import type { AgentTurnRecord } from "#domain/agent-execution";

export type AgentDispatchDeps = {
  database: Database;
  hub: RuntimeHub;
  runtime: RuntimeController;
  browser: AgentBrowser | undefined;
  turns: AgentTurnStore;
  admission: AgentAdmission;
  usageJournal: AgentUsageJournal;
  candidates: AgentCandidates;
  activity: AgentActivity;
  monitor: MonitorTurn;
  isMonitoring(turnID: string): boolean;
};

type TurnContext = {
  owned: AgentTurnRecord;
  intent: AgentIntent;
  changeID: string;
  userID: string;
  turnID: string;
};

type DispatchFlags = { dispatched: boolean; promptSubmitted: boolean };

const workingChangeSet = (promptID: string) => ({
  sessionState: "working" as const,
  meta: expression`${changeTable.meta} || jsonb_build_object('sessionActiveInboxId', ${promptID}::text, 'sessionLastError', NULL::text)`,
  sessionUpdatedAt: expression`now()`,
});

export function createAgentDispatcher(deps: AgentDispatchDeps) {
  const {
    database,
    hub,
    runtime,
    browser,
    turns,
    admission,
    usageJournal,
    candidates,
    activity,
    monitor,
    isMonitoring,
  } = deps;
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

  function releaseForComputeWait(turnID: string, reason: string) {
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
    const checkout = await readWorkspaceGitStatus(hub, attemptID, current.branchName);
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
    ctx: TurnContext,
    attemptID: string,
    isReview: boolean,
  ): Promise<boolean> {
    return database.db.transaction(async (tx) => {
      const [active] = await tx
        .update(agentTurn)
        .set({
          codingRuntimeAttemptId: expression`CASE WHEN ${agentTurn.codingPromptId} IS NOT NULL AND ${agentTurn.codingRuntimeAttemptId} IS NULL THEN ${attemptID}::uuid ELSE ${agentTurn.codingRuntimeAttemptId} END`,
        })
        .where(and(eq(agentTurn.id, ctx.turnID), eq(agentTurn.state, "pending")))
        .returning({ id: agentTurn.id });
      if (!active) return false;
      const implSessionID = isReview ? null : ctx.intent.sessionID;
      await tx
        .update(changeTable)
        .set({
          sessionRuntimeAttemptId: attemptID,
          opencodeSessionId: ctx.intent.sessionID,
          sessionState: "starting",
          sessionActiveTurnId: ctx.turnID,
          sessionUpdatedAt: expression`now()`,
          meta: expression`${changeTable.meta} || jsonb_build_object(
            'sessionImplementationSessionId', COALESCE(${implSessionID}::text, ${changeTable.meta}->>'sessionImplementationSessionId', ${changeTable.opencodeSessionId}),
            'sessionImplementationSessionConfirmedAt', COALESCE(${changeTable.meta}->>'sessionImplementationSessionConfirmedAt',
              CASE WHEN (${changeTable.meta}->>'sessionImplementationSessionId') IS NULL THEN ${changeTable.meta}->>'sessionNativeSessionConfirmedAt' END),
            'sessionNativeSessionConfirmedAt', CASE WHEN ${changeTable.opencodeSessionId} IS NOT DISTINCT FROM ${ctx.intent.sessionID}::text
              THEN ${changeTable.meta}->>'sessionNativeSessionConfirmedAt' END,
            'sessionActiveInboxId', NULL::text,
            'sessionLastError', NULL::text
          )`,
        })
        .where(eq(changeTable.id, ctx.changeID));
      await notifyChangeById(tx, ctx.changeID);
      return true;
    });
  }

  async function failTurnSession(
    turnID: string,
    owned: AgentTurnRecord | null,
    cause: unknown,
    options?: { dispatchFlags?: DispatchFlags },
  ) {
    if (activity.isClosed() || !owned || !("changeId" in owned.command)) return;
    const changeID = owned.command.changeId;
    const summary = bounded(readableError(cause), 2_000);
    const flags = options?.dispatchFlags;
    const sessionFilter = flags
      ? inArray(changeTable.sessionState, ["starting", "working"])
      : ne(changeTable.sessionState, "stopped");
    const isReviewTurn = owned.authority.mode === "build" && Boolean(owned.authority.review);
    const markFailedIn = async (sql: Parameters<typeof markSessionFailedIn>[0]) => {
      if (!isReviewTurn) {
        await sql
          .update(changeTable)
          .set({ submittedCommitSha: null })
          .where(eq(changeTable.id, changeID));
      }
      await markSessionFailedIn(
        sql,
        changeID,
        summary,
        and(
          eq(changeTable.id, changeID),
          eq(changeTable.sessionActiveTurnId, turnID),
          sessionFilter,
        ),
        !isReviewTurn,
      );
    };
    const changed =
      !flags || flags.dispatched
        ? await turns.settle(turnID, "failed", summary, undefined, markFailedIn)
        : (await turns.failPending(turnID, summary, markFailedIn)) ||
          (await turns.settle(turnID, "failed", summary, undefined, markFailedIn));
    if (
      !changed ||
      !flags ||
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

  async function ensureRuntimeStarted(changeID: string, userID: string, initial: CurrentChange) {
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
      throw cause;
    }
  }

  async function prepareRuntimeAttempt(
    ctx: TurnContext,
    isReview: boolean,
    turnSignal: AbortSignal,
  ) {
    turnSignal.throwIfAborted();
    const initial = await readCurrentChange(database, ctx.changeID);
    if (initial.changeState === "starting" && !initial.runtimeAttemptID) {
      clearCapacityRetry(ctx.turnID);
      return null;
    }
    if (ctx.intent.attemptID && ctx.intent.attemptID !== initial.runtimeAttemptID) {
      throw new Error("The recorded runtime generation changed before Build dispatch");
    }
    const { current, capacityWaiting } = await ensureRuntimeStarted(
      ctx.changeID,
      ctx.userID,
      initial,
    );
    turnSignal.throwIfAborted();
    if (!current.runtimeAttemptID) throw new Error("Ticket Sandbox was not created");
    const attemptID = current.runtimeAttemptID;
    if (!(await prepareTurnSession(ctx, attemptID, isReview))) {
      clearCapacityRetry(ctx.turnID);
      return null;
    }
    if (capacityWaiting) return releaseForComputeWait(ctx.turnID, "compute-capacity");
    const wait = await readAttemptComputeWait(attemptID);
    if (wait?.reason) return releaseForComputeWait(ctx.turnID, wait.reason);
    clearCapacityRetry(ctx.turnID);
    return { attemptID, current };
  }

  function prepareTurnOpenCode(
    ctx: TurnContext,
    client: ReturnType<typeof createAttemptOpenCodeClient>,
    attemptID: string,
    isReview: boolean,
    afterConfirm: () => Promise<void>,
  ) {
    return prepareOpenCodeTurnSession({
      database,
      client,
      intent: ctx.intent,
      browser,
      changeID: ctx.changeID,
      attemptID,
      turnID: ctx.turnID,
      isReview,
      afterConfirm,
    });
  }

  async function submitPromptForTurn(
    ctx: TurnContext,
    attemptID: string,
    current: CurrentChange,
    flags: DispatchFlags,
    turnSignal: AbortSignal,
  ) {
    const { owned, intent, changeID, turnID } = ctx;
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
    const client = createAttemptOpenCodeClient(hub, readyChange.runtimeAttemptID);
    const [{ location }] = await Promise.all([
      awaitOpenCodeModel(client, {
        modelID: modelId,
        providerID: "kabiro",
        checkServerInfo: true,
        signal: turnSignal,
        authorized: async () => !activity.isClosed() && !turnSignal.aborted,
      }).then(() => readOpenCodeWorkspace(client)),
      reviewAuthority ? Promise.resolve() : installNativeSkills(attemptID, intent),
    ]);
    if (!(await turns.beginDispatch(turnID))) {
      throw new CommandError("conflict", "Build authority changed before dispatch");
    }
    flags.dispatched = true;
    if (reviewAuthority) {
      await prepareReviewApps(attemptID, current, reviewAuthority.commitSha, turnSignal);
    }
    const permissions = [
      ...(reviewAuthority
        ? candidateReviewPermissions
        : [
            { action: "*", resource: "*", effect: "allow" as const },
            { action: "skill", resource: "*", effect: "deny" as const },
            ...skillRevisionIds.map((id) => ({
              action: "skill",
              resource: `kabiro-${id}`,
              effect: "allow" as const,
            })),
          ]),
      { action: "question", resource: "*", effect: "deny" as const },
    ];
    if (intent.bootstrap) {
      await client.session.create({
        id: intent.sessionID,
        title: intent.title,
        location,
        model: { providerID: "kabiro", id: modelId },
        permissions,
      });
    }
    await prepareTurnOpenCode(ctx, client, attemptID, Boolean(reviewAuthority), async () => {
      await Promise.all([
        ...(intent.bootstrap
          ? [client.session.switchAgent({ sessionID: intent.sessionID, agent: "build" })]
          : []),
        usageJournal.prepare(turnID),
      ]);
    });
    flags.promptSubmitted = true;
    await promptRecordedOpenCodeInput(client, intent, true);
    const running = await turns.markRunning(turnID, async (tx) => {
      const [row] = await tx
        .update(changeTable)
        .set(workingChangeSet(intent.promptID))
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
        await tx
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
      await notifyChangeById(tx, changeID);
    });
    if (!running) {
      throw new CommandError("conflict", "Build authority changed after prompt acceptance");
    }
    await monitor(changeID, owned.id, {
      promptID: intent.promptID,
      signal: turnSignal,
    });
  }

  async function runOwnedTurn(
    turnID: string,
    activeSet: Set<string>,
    claim: () => Promise<AgentTurnRecord | null>,
    run: (ctx: TurnContext, turnSignal: AbortSignal) => Promise<void>,
    options?: {
      dispatchFlags?: DispatchFlags;
      onUnclaimed?: () => void;
      onError?: () => void;
    },
  ) {
    activeSet.add(turnID);
    let owned: AgentTurnRecord | null = null;
    try {
      owned = await claim();
      if (owned?.authority.mode !== "build" || !("changeId" in owned.command)) {
        options?.onUnclaimed?.();
        return;
      }
      const intent = await admission.intent(turnID);
      const ctx: TurnContext = {
        owned,
        intent,
        changeID: owned.command.changeId,
        userID: owned.command.createdBy,
        turnID,
      };
      await run(ctx, activity.signal);
    } catch (cause) {
      options?.onError?.();
      await failTurnSession(turnID, owned, cause, options);
    } finally {
      await browser?.closeTurn(turnID);
      activeSet.delete(turnID);
    }
  }

  const execute: ExecuteTurn = async (turnID: string) => {
    if (activity.isClosed() || starters.has(turnID)) return;
    const flags: DispatchFlags = { dispatched: false, promptSubmitted: false };
    await runOwnedTurn(
      turnID,
      starters,
      () => turns.getPending(turnID),
      async (ctx, turnSignal) => {
        const isReview = Boolean(
          ctx.owned.authority.mode === "build" && ctx.owned.authority.review,
        );
        const ready = await prepareRuntimeAttempt(ctx, isReview, turnSignal);
        if (!ready) return;
        await submitPromptForTurn(ctx, ready.attemptID, ready.current, flags, turnSignal);
      },
      {
        dispatchFlags: flags,
        onUnclaimed: () => clearCapacityRetry(turnID),
        onError: () => clearCapacityRetry(turnID),
      },
    );
  };

  async function restoreWorkingSession(ctx: TurnContext, attemptID: string): Promise<boolean> {
    const liveTurn = database.db
      .select({ id: agentTurn.id })
      .from(agentTurn)
      .where(and(eq(agentTurn.id, ctx.turnID), eq(agentTurn.state, "running")));
    const rows = await database.db
      .update(changeTable)
      .set(workingChangeSet(ctx.intent.promptID))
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
    ctx: TurnContext,
    attemptID: string,
    client: ReturnType<typeof createAttemptOpenCodeClient>,
    work: Awaited<ReturnType<typeof observeOpenCodeWork>>,
    messages: Awaited<ReturnType<typeof readOpenCodeInputMessages>>,
    state: { queueWakeRequested: boolean },
    turnSignal: AbortSignal,
  ): Promise<"continue" | "sleep" | "done"> {
    const { intent, changeID, turnID } = ctx;
    await recordNativeSkillLoads(database, turnID, intent.promptID, messages.data);
    const input = messages.data.find((m) => m.type === "user" && m.id === intent.promptID);
    if (!input) {
      await usageJournal.prepare(turnID);
      const admitted = await promptRecordedOpenCodeInput(client, intent, false);
      if (admitted.state === "queued" && !state.queueWakeRequested) {
        await promptRecordedOpenCodeInput(client, intent, true);
        state.queueWakeRequested = true;
        return "continue";
      }
      return "sleep";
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
      await monitor(changeID, turnID, { signal: turnSignal });
    }
    return "done";
  }

  async function readyAttemptForRecovery(
    ctx: TurnContext,
    lastObservedAt: number,
  ): Promise<{ status: "stop" } | { status: "wait" } | { status: "observe"; value: string }> {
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
    assertObservationWindow(lastObservedAt);
    if (ctx.owned.authority.mode !== "build") return { status: "stop" };
    return current.runtimeState === "ready" && hub.connected(ctx.intent.attemptID)
      ? { status: "observe", value: ctx.intent.attemptID }
      : { status: "wait" };
  }

  async function runRecoveryLoop(ctx: TurnContext, turnSignal: AbortSignal) {
    const state = { queueWakeRequested: false };
    await runOpenCodeObservationLoop({
      isClosed: activity.isClosed,
      signal: turnSignal,
      check: (lastObservedAt) => readyAttemptForRecovery(ctx, lastObservedAt),
      async observe(attemptID, markObserved) {
        if (ctx.owned.authority.mode !== "build") return "done";
        const client = createAttemptOpenCodeClient(hub, attemptID);
        await prepareTurnOpenCode(ctx, client, attemptID, Boolean(ctx.owned.authority.review), () =>
          usageJournal.drain(ctx.turnID, client, ctx.intent.sessionID),
        );
        const [work, messages] = await Promise.all([
          observeOpenCodeWork(client, ctx.intent.sessionID),
          readOpenCodeInputMessages(
            client,
            ctx.intent.sessionID,
            ctx.intent.promptID,
            AbortSignal.any([turnSignal, AbortSignal.timeout(5_000)]),
          ),
        ]);
        markObserved();
        return reconcileObserved(ctx, attemptID, client, work, messages, state, turnSignal);
      },
      isTransientError: (cause) => isOpenCodeObservationTransportError(cause),
    });
  }

  async function recoverExternal(turnID: string) {
    if (
      activity.isClosed() ||
      recovering.has(turnID) ||
      isMonitoring(turnID) ||
      starters.has(turnID)
    ) {
      return;
    }
    await runOwnedTurn(
      turnID,
      recovering,
      () => turns.claimExternalRecovery(turnID),
      runRecoveryLoop,
    );
  }

  function dispatchTurnList(pending: readonly { id: string }[], changeID?: string) {
    for (const turn of pending) activity.run(execute(turn.id), changeID);
    return pending.length > 0;
  }

  return {
    execute,

    async recover() {
      if (activity.isClosed()) return;
      const [liveTurns, uncommitted] = await Promise.all([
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
              eq(agentTurn.changeId, changeTable.id),
              eq(agentTurn.state, "completed"),
              expression`(${agentTurn.authority}->'review') IS NULL`,
              expression`(${agentTurn.meta}->>'committedSha') IS NULL`,
              expression`(${agentTurn.meta}->>'emptyCommitSummary') IS NULL`,
            ),
          )
          .orderBy(asc(agentTurn.createdAt)),
      ]);
      for (const turn of liveTurns) {
        activity.run(turn.state === "pending" ? execute(turn.id) : recoverExternal(turn.id));
      }
      for (const turn of uncommitted) activity.run(candidates.commitTurn(turn.id));
    },

    async dispatchPending(changeID: string) {
      const pending = await database.db
        .select({ id: agentTurn.id })
        .from(agentTurn)
        .innerJoin(changeTable, eq(changeTable.id, agentTurn.changeId))
        .where(
          and(
            eq(changeTable.id, changeID),
            inArray(changeTable.state, ["starting", "active"]),
            eq(agentTurn.state, "pending"),
          ),
        );
      dispatchTurnList(pending, changeID);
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
      dispatchTurnList(pending);
    },

    async dispatchReadyPending(): Promise<boolean> {
      if (activity.isClosed()) return false;
      const pending = await database.db.execute<{ id: string }>(expression`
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
        ORDER BY turn.created_at LIMIT 16`);
      return dispatchTurnList(pending);
    },
  };
}

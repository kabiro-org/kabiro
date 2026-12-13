import {
  and,
  asc,
  eq,
  exists,
  sql as expression,
  gt,
  inArray,
  isNotNull,
  ne,
  not,
  or,
} from "drizzle-orm";
import { drizzleTransaction } from "#db/client";
import { notifyChangeById } from "#db/invalidation";
import { agentTurn, change as changeTable } from "#db/schema";
import { nativeLifecycleWindowMS } from "#domain/runtime";
import type { RuntimeHub } from "../../coding/runtime/api";
import { CommandError } from "../../shared/command-error";
import { createAgentCandidates } from "./candidate-agent";
import {
  type AgentActivity,
  type AgentAdmission,
  type AgentBrowser,
  type AgentCandidates,
  type AgentSessionArchives,
  type AgentStop,
  type AgentTurnStore,
  type AgentUsageJournal,
  confirmNativeSession,
  type Database,
  type ExecuteTurn,
  type MonitorTurn,
  type ReconcileStop,
  type RenewExecution,
  type RuntimeController,
  readAgentRow,
  readCurrentChange,
  recordNativeSkillLoads,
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
  assertOpenCodeSessionMatches,
  classifyAgentTurn,
  connectTurnBrowserAndSources,
  startExecutionRenewal,
  syncOpenCodeTurnGuidance,
} from "./turn-lifecycle";
import type { AgentTurnRecord } from "./turn-record";

type ExternalTurnRecoveryDeps = {
  database: Database;
  hub: RuntimeHub;
  browser: AgentBrowser | undefined;
  turns: AgentTurnStore;
  admission: AgentAdmission;
  usageJournal: AgentUsageJournal;
  activity: AgentActivity;
  renewExecution: RenewExecution;
  monitor: MonitorTurn;
  isMonitoring(turnID: string): boolean;
  isStarting(turnID: string): boolean;
};

function createExternalTurnRecovery(deps: ExternalTurnRecoveryDeps) {
  const {
    database,
    hub,
    browser,
    turns,
    admission,
    usageJournal,
    activity,
    renewExecution,
    monitor,
    isMonitoring,
    isStarting,
  } = deps;
  const recovering = new Set<string>();

  type RecoveryContext = {
    owned: AgentTurnRecord;
    intent: Awaited<ReturnType<AgentAdmission["intent"]>>;
    changeID: string;
    turnID: string;
    ownerToken: string;
  };
  type RecoveryAttemptContext = RecoveryContext & {
    client: ReturnType<typeof createOpenCodeClient>;
    attemptID: string;
  };

  const liveRunningTurnExists = (
    db: Database["db"] | ReturnType<typeof drizzleTransaction>,
    turnID: string,
    ownerToken: string,
  ) =>
    exists(
      db
        .select({ id: agentTurn.id })
        .from(agentTurn)
        .where(
          and(
            eq(agentTurn.id, turnID),
            eq(agentTurn.state, "running"),
            eq(agentTurn.ownerToken, ownerToken),
            gt(agentTurn.ownerExpiresAt, expression`clock_timestamp()`),
          ),
        ),
    );

  async function restoreWorkingSession(
    db: Database["db"] | ReturnType<typeof drizzleTransaction>,
    ctx: RecoveryAttemptContext,
    terminal: boolean,
  ): Promise<boolean> {
    const rows = await db
      .update(changeTable)
      .set({
        sessionState: "working",
        meta: terminal
          ? expression`${changeTable.meta} || jsonb_build_object('sessionLastError', NULL::text)`
          : expression`${changeTable.meta} || jsonb_build_object('sessionActiveInboxId', ${ctx.intent.promptID}::text, 'sessionLastError', NULL::text)`,
        sessionUpdatedAt: expression`now()`,
      })
      .where(
        and(
          eq(changeTable.id, ctx.changeID),
          eq(changeTable.sessionActiveTurnId, ctx.turnID),
          ne(changeTable.sessionState, "stopped"),
          eq(changeTable.opencodeSessionId, ctx.intent.sessionID),
          ...(terminal
            ? [
                expression`(${changeTable.meta}->>'sessionActiveInboxId') = ${ctx.intent.promptID}::text`,
                not(changeTable.sessionStopPending),
                expression`${changeTable.sessionRuntimeAttemptId} = ${ctx.attemptID}::uuid`,
              ]
            : [eq(changeTable.sessionRuntimeAttemptId, ctx.attemptID)]),
          liveRunningTurnExists(db, ctx.turnID, ctx.ownerToken),
        ),
      )
      .returning({ id: changeTable.id });
    if (rows.length === 1) await notifyChangeById(db, ctx.changeID);
    return rows.length === 1;
  }

  async function claimTurnForRecovery(turnID: string): Promise<AgentTurnRecord | null> {
    // A restarted Kabiro may arrive before the dead process's lease expires.
    // Wait for that lease, never infer process death merely from startup.
    for (let observation = 0; observation < 60 && !activity.isClosed(); observation += 1) {
      const owned = await turns.claimExternalRecovery(turnID);
      if (owned) return owned;
      const [current] = await database.db
        .select({
          state: agentTurn.state,
          changeId: agentTurn.changeId,
          ownerToken: agentTurn.ownerToken,
          ownerExpiresAt: agentTurn.ownerExpiresAt,
          expired: expression<boolean>`${agentTurn.ownerExpiresAt} <= clock_timestamp()`,
          remainingMs: expression<number>`EXTRACT(EPOCH FROM (${agentTurn.ownerExpiresAt} - clock_timestamp()))::float8 * 1000`,
        })
        .from(agentTurn)
        .where(eq(agentTurn.id, turnID));
      if (!current?.changeId || !["dispatching", "running", "uncertain"].includes(current.state)) {
        return null;
      }
      if (!current.ownerToken || !current.ownerExpiresAt || current.expired) {
        return turns.claimExternalRecovery(turnID);
      }
      await Bun.sleep(Math.min(Math.max(current.remainingMs, 0) + 50, 1_000));
    }
    return null;
  }

  async function verifyRecoveryRuntime(
    ctx: RecoveryContext,
    lastObservedAt: number,
  ): Promise<{ ready: false } | { ready: true; attemptID: string }> {
    const { changeID, turnID, ownerToken, intent } = ctx;
    if (!(await turns.renew(turnID, ownerToken)))
      throw new CommandError("conflict", "Build authority changed before external recovery");
    const session = await readAgentRow(database, changeID);
    const current = await readCurrentChange(database, changeID);
    if (
      !session ||
      session.activeTurnID !== turnID ||
      session.state === "stopped" ||
      session.sessionID !== intent.sessionID ||
      !intent.attemptID ||
      session.runtimeAttemptID !== intent.attemptID ||
      current.runtimeAttemptID !== intent.attemptID
    )
      throw new Error("Recorded OpenCode work no longer owns this session and runtime generation");
    if (["failed", "stopped"].includes(current.runtimeState ?? ""))
      throw new Error("Recorded OpenCode runtime is no longer running");
    if (performance.now() - lastObservedAt >= nativeLifecycleWindowMS)
      throw new Error(
        "OpenCode execution could not be observed within the recovery window; its outcome is uncertain",
      );
    if (current.runtimeState !== "ready" || !hub.connected(intent.attemptID)) {
      return { ready: false };
    }
    return { ready: true, attemptID: intent.attemptID };
  }

  async function observeRecoveryState(ctx: RecoveryAttemptContext): Promise<
    | { status: "retry" }
    | { status: "done" }
    | {
        status: "observed";
        work: Awaited<ReturnType<typeof observeOpenCodeWork>>;
        messages: Awaited<ReturnType<typeof readOpenCodeInputMessages>>;
      }
  > {
    const { client, owned, intent, changeID, turnID, ownerToken } = ctx;
    if (owned.authority.mode !== "build") return { status: "done" };
    try {
      const { location } = await readOpenCodeWorkspace(client);
      const retained = await client.session.get(
        { sessionID: intent.sessionID },
        { signal: AbortSignal.any([activity.signal, AbortSignal.timeout(5_000)]) },
      );
      assertOpenCodeSessionMatches(
        retained,
        {
          sessionID: intent.sessionID,
          directory: location.directory,
          modelID: owned.authority.modelId,
        },
        "Recovered OpenCode session does not match its recorded configuration",
      );
      if ((await admission.terminalObservation(intent)).terminal) {
        // A durable terminal observation closes inference, including after
        // process loss. Do not re-admit/wake its input or recreate grants.
        let restored = false;
        const allowed = await turns.validateExecution(turnID, ownerToken, async (sql) => {
          restored = await restoreWorkingSession(drizzleTransaction(sql), ctx, true);
        });
        if (allowed && restored)
          await monitor(changeID, owned.command.createdBy, turnID, ownerToken);
        return { status: "done" };
      }
      await syncOpenCodeTurnGuidance(client, intent, Boolean(owned.authority.review));
      await usageJournal.drain(turnID, client, intent.sessionID);
      const [work, messages] = await Promise.all([
        observeOpenCodeWork(client, intent.sessionID),
        readOpenCodeInputMessages(
          client,
          intent.sessionID,
          intent.promptID,
          AbortSignal.any([activity.signal, AbortSignal.timeout(5_000)]),
        ),
      ]);
      return { status: "observed", work, messages };
    } catch (cause) {
      if (!isOpenCodeObservationTransportError(cause)) throw cause;
      // These reads and exact idempotent guidance bindings may repeat,
      // never inference. Recheck Stop, ownership and runtime next time.
      return { status: "retry" };
    }
  }

  async function admitOrWakeMissingInput(
    ctx: RecoveryAttemptContext,
    queueWakeRequested: boolean,
  ): Promise<boolean> {
    const { client, changeID, turnID, ownerToken, attemptID, intent } = ctx;
    // The exact deterministic admission may still be queued, or dispatch
    // may have stopped before admission. This endpoint can admit missing
    // input, so revalidate execution rather than treating it as a read.
    if (!(await turns.validateExecution(turnID, ownerToken)))
      throw new CommandError("conflict", "Build authority changed before queue admission");
    await ensureOpenCodeMessageBoundary(client, intent.sessionID);
    await usageJournal.prepare(turnID, client, intent.sessionID);
    const admitted = await promptRecordedOpenCodeInput(client, intent, false);
    if (admitted.state !== "queued" || queueWakeRequested) return false;
    const latest = await readCurrentChange(database, changeID);
    const latestSession = await readAgentRow(database, changeID);
    if (
      latest.runtimeAttemptID !== attemptID ||
      latest.runtimeState !== "ready" ||
      latestSession?.activeTurnID !== turnID ||
      latestSession.sessionID !== intent.sessionID ||
      latestSession.state === "stopped" ||
      !hub.connected(attemptID) ||
      !(await turns.validateExecution(turnID, ownerToken))
    )
      throw new CommandError("conflict", "Build authority changed before queue wake");
    // Pinned wake drains pending input only. It is not the explicit
    // Session resume that can force another provider attempt. Reusing
    // the exact ID also cannot add a second input if promotion races us.
    await promptRecordedOpenCodeInput(client, intent, true);
    return true;
  }

  async function reconcileObservedRecovery(
    ctx: RecoveryAttemptContext,
    work: Awaited<ReturnType<typeof observeOpenCodeWork>>,
    messages: Awaited<ReturnType<typeof readOpenCodeInputMessages>>,
    state: { queueWakeRequested: boolean },
  ): Promise<"continue" | "sleep" | "done"> {
    const { client, owned, intent, changeID, turnID, ownerToken, attemptID } = ctx;
    await confirmNativeSession(database, changeID, turnID, attemptID, intent.sessionID);
    await connectTurnBrowserAndSources({
      browser,
      client,
      turnID,
      ownerToken,
      isReview: owned.authority.mode === "build" && Boolean(owned.authority.review),
    });
    await recordNativeSkillLoads(
      database,
      turns,
      turnID,
      ownerToken,
      intent.promptID,
      messages.data,
    );
    const input = messages.data.find(
      (message) => message.type === "user" && message.id === intent.promptID,
    );
    if (!input) {
      if (await admitOrWakeMissingInput(ctx, state.queueWakeRequested)) {
        state.queueWakeRequested = true;
        return "continue";
      }
      // Promotion and message observation can race. Never wake a promoted
      // incomplete input; observe its exact history on the next iteration.
      return "sleep";
    }
    if (input.type !== "user" || input.text !== intent.text)
      throw new Error(
        "The recorded OpenCode input is not identifiable in message history; no execution was repeated",
      );
    if (!(await turns.validateExecution(turnID, ownerToken)))
      throw new CommandError("conflict", "Build authority changed before restoring execution");
    const outcome = classifyAgentTurn(
      messages.data.map((message) => ({
        id: message.id,
        type: message.type,
        created: message.time.created,
        ...(message.type === "assistant"
          ? { completed: message.time.completed, finish: message.finish, error: message.error }
          : {}),
      })),
      intent.promptID,
      work.running,
    );
    if (outcome.state === "pending" && !work.running)
      throw new Error(
        "Recorded OpenCode input is retained, but no running or completed outcome can be established; no inference was repeated",
      );
    if (await restoreWorkingSession(database.db, ctx, false))
      await monitor(changeID, owned.command.createdBy, turnID, ownerToken);
    return "done";
  }

  async function runRecoveryLoop(ctx: RecoveryContext) {
    const state = { queueWakeRequested: false };
    let lastObservedAt = performance.now();
    while (!activity.isClosed()) {
      const runtime = await verifyRecoveryRuntime(ctx, lastObservedAt);
      if (!runtime.ready) {
        await Bun.sleep(1_000);
        continue;
      }
      const attemptCtx: RecoveryAttemptContext = {
        ...ctx,
        attemptID: runtime.attemptID,
        client: createOpenCodeClient(
          createChangeAgentTransport(database, hub, runtime.attemptID, ctx.turnID, ctx.ownerToken),
        ),
      };
      const observed = await observeRecoveryState(attemptCtx);
      if (observed.status === "done") return;
      if (observed.status === "retry") {
        await Bun.sleep(1_000);
        continue;
      }
      lastObservedAt = performance.now();
      const step = await reconcileObservedRecovery(
        attemptCtx,
        observed.work,
        observed.messages,
        state,
      );
      if (step === "done") return;
      if (step === "sleep") await Bun.sleep(1_000);
    }
  }

  return async function recoverExternal(turnID: string) {
    if (activity.isClosed() || recovering.has(turnID) || isMonitoring(turnID) || isStarting(turnID))
      return;
    recovering.add(turnID);
    let owned: AgentTurnRecord | null = null;
    let stopRenewal: (() => Promise<void>) | undefined;
    try {
      owned = await claimTurnForRecovery(turnID);
      if (!owned?.ownerToken || owned.authority.mode !== "build" || !("changeId" in owned.command))
        return;
      const ownerToken = owned.ownerToken;
      const changeID = owned.command.changeId;
      const intent = await admission.intent(turnID);
      stopRenewal = startExecutionRenewal(activity, renewExecution, turnID, ownerToken);
      await runRecoveryLoop({ owned, changeID, turnID, ownerToken, intent });
    } catch (cause) {
      if (!activity.isClosed() && owned?.ownerToken && "changeId" in owned.command) {
        const summary = bounded(readableError(cause), 2_000);
        if (await turns.settle(turnID, owned.ownerToken, "uncertain", summary)) {
          await database.db
            .update(changeTable)
            .set({
              sessionState: "failed",
              meta: expression`${changeTable.meta} || jsonb_build_object('sessionLastError', ${summary}::text)`,
              sessionUpdatedAt: expression`now()`,
            })
            .where(
              and(
                eq(changeTable.id, owned.command.changeId),
                eq(changeTable.sessionActiveTurnId, turnID),
                ne(changeTable.sessionState, "stopped"),
                exists(
                  database.db
                    .select({ id: agentTurn.id })
                    .from(agentTurn)
                    .where(and(eq(agentTurn.id, turnID), eq(agentTurn.state, "uncertain"))),
                ),
              ),
            );
          await notifyChangeById(database.db, owned.command.changeId);
        }
      }
    } finally {
      await stopRenewal?.();
      await browser?.closeTurn(turnID);
      recovering.delete(turnID);
    }
  };
}

type StopReconcilerDeps = {
  database: Database;
  stop: AgentStop;
  activity: AgentActivity;
};

export function createStopReconciler(deps: StopReconcilerDeps): ReconcileStop {
  const { database, stop, activity } = deps;
  const stopping = new Set<string>();
  const readyStops = new Set<string>();

  async function confirmStopWithRetries(
    changeID: string,
    target: NonNullable<Awaited<ReturnType<typeof readAgentRow>>> & { stopID: string },
  ) {
    for (let observation = 0; observation < 5 && !activity.isClosed(); observation += 1) {
      const session = observation === 0 ? target : await readAgentRow(database, changeID);
      if (!session?.stopPending || session.stopID !== target.stopID) return true;
      try {
        if (await stop.confirm(changeID, target.stopID)) return true;
      } catch {
        /* Keep admission blocked until persisted Stop is confirmed. */
      }
      if (observation < 4 && !activity.isClosed()) await Bun.sleep(1_000);
    }
    return false;
  }

  async function reconcileStop(changeID: string, runtimeReady = false, expectedStopID?: string) {
    if (activity.isClosed()) return;
    const target = await readAgentRow(database, changeID);
    if (
      activity.isClosed() ||
      !target?.stopPending ||
      !target.stopID ||
      (expectedStopID && target.stopID !== expectedStopID)
    )
      return;
    const stopID = target.stopID;
    if (stopping.has(stopID)) {
      // Readiness can arrive while the final old observation still sees a
      // disconnected runtime. Coalesce one follow-up instead of losing it.
      if (runtimeReady) readyStops.add(stopID);
      return;
    }
    stopping.add(stopID);
    try {
      const confirmed = await confirmStopWithRetries(changeID, { ...target, stopID });
      if (!confirmed && !activity.isClosed())
        await stop.recordUnconfirmed(changeID, {
          stopID,
          attemptID: target.runtimeAttemptID,
          sessionID: target.sessionID,
        });
    } finally {
      stopping.delete(stopID);
      const becameReady = readyStops.delete(stopID);
      if (becameReady && !activity.isClosed()) activity.run(reconcileStop(changeID, false, stopID));
    }
  }

  return reconcileStop;
}

type AgentRecoveryDeps = {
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
  execute: ExecuteTurn;
  isMonitoring(turnID: string): boolean;
  isStarting(turnID: string): boolean;
};

async function reconcileFailedSessionProjections(database: Database): Promise<void> {
  // Failure settlement and its Session projection can lose their connection
  // independently. Restore only the exact failed Turn's diagnostic state;
  // this neither executes work nor resolves uncertain external outcomes.
  const reconciled = await database.db
    .update(changeTable)
    .set({
      sessionState: "failed",
      meta: expression`${changeTable.meta} || jsonb_build_object('sessionLastError', ${agentTurn.outcomeSummary}::text)`,
      sessionUpdatedAt: expression`now()`,
    })
    .from(agentTurn)
    .where(
      and(
        eq(changeTable.sessionActiveTurnId, agentTurn.id),
        eq(agentTurn.state, "failed"),
        inArray(changeTable.state, ["starting", "active"]),
        inArray(changeTable.sessionState, ["starting", "working"]),
        not(changeTable.sessionStopPending),
        eq(agentTurn.changeId, changeTable.id),
        eq(changeTable.runtimeAttemptId, changeTable.sessionRuntimeAttemptId),
        isNotNull(agentTurn.codingPromptId),
        eq(agentTurn.codingSessionId, changeTable.opencodeSessionId),
        eq(agentTurn.codingRuntimeAttemptId, changeTable.sessionRuntimeAttemptId),
        or(
          and(
            eq(changeTable.sessionState, "starting"),
            expression`(${changeTable.meta}->>'sessionActiveInboxId') IS NULL`,
          ),
          and(
            eq(changeTable.sessionState, "working"),
            expression`(${changeTable.meta}->>'sessionActiveInboxId') = ${agentTurn.codingPromptId}`,
          ),
        ),
      ),
    )
    .returning({ id: changeTable.id });
  for (const row of reconciled) await notifyChangeById(database.db, row.id);
}

export function createAgentRecovery(deps: AgentRecoveryDeps) {
  const { database, hub, archives, activity, reconcileStop, execute } = deps;
  const candidates = deps.candidates ?? createAgentCandidates(database, hub, activity.isClosed);
  const recoverExternal = createExternalTurnRecovery(deps);

  const listTurnsByState = (
    states: readonly ("pending" | "dispatching" | "running" | "uncertain")[],
  ) =>
    database.db
      .select({ id: agentTurn.id })
      .from(agentTurn)
      .where(and(isNotNull(agentTurn.changeId), inArray(agentTurn.state, [...states])))
      .orderBy(asc(agentTurn.createdAt));

  async function recover() {
    if (activity.isClosed()) return;
    activity.run(archives.savePending());
    await reconcileFailedSessionProjections(database);
    for (const turn of await listTurnsByState(["dispatching", "running", "uncertain"]))
      activity.run(recoverExternal(turn.id));
    for (const turn of await listTurnsByState(["pending"])) activity.run(execute(turn.id));
    const uncommitted = await database.db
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
      .orderBy(asc(agentTurn.createdAt));
    for (const turn of uncommitted) activity.run(candidates.commitTurn(turn.id));
    const stopped = await database.db
      .select({ changeID: changeTable.id })
      .from(changeTable)
      .where(eq(changeTable.sessionStopPending, true));
    for (const session of stopped) activity.run(reconcileStop(session.changeID));
  }

  // Startup runs before the Connector listener exists. Readiness resumes
  // recorded Stop only, never an inference request or new runtime.
  function recoverRuntimeWork(attemptID: string) {
    activity.run(archives.savePending());
    const work = (async () => {
      const stopped = await database.db
        .select({ changeID: changeTable.id })
        .from(changeTable)
        .where(
          and(
            eq(changeTable.sessionRuntimeAttemptId, attemptID),
            eq(changeTable.sessionStopPending, true),
          ),
        );
      await Promise.all(stopped.map((session) => reconcileStop(session.changeID, true)));
    })();
    activity.run(work);
    return work;
  }

  async function dispatchRuntimePending(attemptID: string) {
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
  }

  async function recoverRetainedStops(): Promise<boolean> {
    if (activity.isClosed()) return false;
    const stopped = await database.client<{ changeID: string }[]>`
      SELECT session.id AS "changeID" FROM kabiro.change session
      JOIN kabiro.runtime_attempt attempt ON attempt.id=session.session_runtime_attempt_id
      WHERE session.session_stop_pending AND attempt.state IN ('failed','stopped','paused')`;
    for (const session of stopped) activity.run(reconcileStop(session.changeID));
    return stopped.length > 0;
  }

  async function dispatchReadyPending(): Promise<boolean> {
    if (activity.isClosed()) return false;
    activity.run(archives.savePending());
    const pending = await database.client<
      Array<{ id: string }>
    >`SELECT turn.id FROM kabiro.agent_turn turn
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
  }

  return {
    recover,
    recoverRuntimeWork,
    dispatchRuntimePending,
    recoverRetainedStops,
    dispatchReadyPending,
  };
}

import { and, eq, exists, sql as expression, gt, ne, not } from "drizzle-orm";
import { drizzleTransaction } from "#db/client";
import { agentTurn, change } from "#db/schema";
import { nativeLifecycleWindowMS } from "#domain/runtime/timing";
import { CommandError } from "../../shared/command-error";
import type { RuntimeHub } from "../../coding/runtime/api";
import { createChangeAgentTransport } from "./change-transport";
import {
  type AgentActivity,
  type AgentAdmission,
  type AgentBrowser,
  type AgentTurnStore,
  type AgentUsageJournal,
  type AgentWriters,
  confirmNativeSession,
  type Database,
  type MonitorTurn,
  type RenewExecution,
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
import {
  assertOpenCodeSessionMatches,
  connectTurnBrowserAndSources,
  startExecutionRenewal,
  syncOpenCodeTurnGuidance,
} from "./turn-lifecycle";
import { classifyAgentTurn } from "./turn-outcome";
import type { AgentTurnRecord } from "./turn-record";

export type ExternalTurnRecoveryDeps = {
  database: Database;
  hub: RuntimeHub;
  browser: AgentBrowser | undefined;
  writers: AgentWriters | undefined;
  turns: AgentTurnStore;
  admission: AgentAdmission;
  usageJournal: AgentUsageJournal;
  activity: AgentActivity;
  renewExecution: RenewExecution;
  monitor: MonitorTurn;
  isMonitoring(turnID: string): boolean;
  isStarting(turnID: string): boolean;
};

export function createExternalTurnRecovery(deps: ExternalTurnRecoveryDeps) {
  const {
    database,
    hub,
    browser,
    writers,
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
      .update(change)
      .set({
        sessionState: "working",
        meta: terminal
          ? expression`${change.meta} || jsonb_build_object('sessionLastError', NULL::text)`
          : expression`${change.meta} || jsonb_build_object('sessionActiveInboxId', ${ctx.intent.promptID}::text, 'sessionLastError', NULL::text)`,
        sessionUpdatedAt: expression`now()`,
      })
      .where(
        and(
          eq(change.id, ctx.changeID),
          eq(change.sessionActiveTurnId, ctx.turnID),
          ne(change.sessionState, "stopped"),
          eq(change.opencodeSessionId, ctx.intent.sessionID),
          ...(terminal
            ? [
                expression`(${change.meta}->>'sessionActiveInboxId') = ${ctx.intent.promptID}::text`,
                not(change.sessionStopPending),
                expression`${change.sessionRuntimeAttemptId} = ${ctx.attemptID}::uuid`,
              ]
            : [eq(change.sessionRuntimeAttemptId, ctx.attemptID)]),
          liveRunningTurnExists(db, ctx.turnID, ctx.ownerToken),
        ),
      )
      .returning({ id: change.id });
    return rows.length === 1;
  }

  async function claimTurnForRecovery(turnID: string): Promise<AgentTurnRecord | null> {
    // A restarted Kabiro may arrive before the dead process's lease expires.
    // Wait for that lease, never infer process death merely from startup.
    for (let observation = 0; observation < 60 && !activity.isClosed(); observation += 1) {
      const current = await turns.get(turnID);
      if (!current || !["dispatching", "running", "uncertain"].includes(current.state)) return null;
      const owned = await turns.claimExternalRecovery(turnID);
      if (owned) return owned;
      await Bun.sleep(1_000);
    }
    return null;
  }

  async function verifyRecoveryRuntime(
    ctx: RecoveryContext,
    lastObservedAt: number,
  ): Promise<{ ready: false } | { ready: true; attemptID: string }> {
    const { changeID, turnID, ownerToken, intent } = ctx;
    if (
      !(await turns.renew(turnID, ownerToken)) ||
      !(await turns.validateExecution(turnID, ownerToken))
    )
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
    if (["failed", "stopped", "cleanup-failed"].includes(current.runtimeState ?? ""))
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
      if (!writers)
        throw new CommandError("unavailable", "Change writer enforcement is not configured");
      if (!(await writers.prepareAgent(changeID, turnID)))
        throw new CommandError(
          "conflict",
          "Previous Workspace commands have not stopped during execution recovery",
        );
      await runRecoveryLoop({ owned, changeID, turnID, ownerToken, intent });
    } catch (cause) {
      if (!activity.isClosed() && owned?.ownerToken && "changeId" in owned.command) {
        const summary = bounded(readableError(cause), 2_000);
        if (await turns.settle(turnID, owned.ownerToken, "uncertain", summary)) {
          await database.db
            .update(change)
            .set({
              sessionState: "failed",
              meta: expression`${change.meta} || jsonb_build_object('sessionLastError', ${summary}::text)`,
              sessionUpdatedAt: expression`now()`,
            })
            .where(
              and(
                eq(change.id, owned.command.changeId),
                eq(change.sessionActiveTurnId, turnID),
                ne(change.sessionState, "stopped"),
                exists(
                  database.db
                    .select({ id: agentTurn.id })
                    .from(agentTurn)
                    .where(and(eq(agentTurn.id, turnID), eq(agentTurn.state, "uncertain"))),
                ),
              ),
            );
        }
      }
    } finally {
      await stopRenewal?.();
      await browser?.closeTurn(turnID);
      recovering.delete(turnID);
    }
  };
}

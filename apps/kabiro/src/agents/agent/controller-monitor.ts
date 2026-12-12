import { and, eq, exists, sql as expression, inArray } from "drizzle-orm";
import { drizzleTransaction } from "#db/client";
import { notifyChangeById } from "#db/invalidation";
import { agentTurn, candidateReview, change } from "#db/schema";
import { candidateReviewResultInput } from "#domain/review";
import { nativeLifecycleWindowMS } from "#domain/runtime";
import type { RuntimeHub } from "../../coding/runtime/api";
import { CommandError } from "../../shared/command-error";
import {
  type AgentActivity,
  type AgentAdmission,
  type AgentBrowser,
  type AgentCandidates,
  type AgentRow,
  type AgentSessionArchives,
  type AgentStop,
  type AgentTurnStore,
  type AgentUsageJournal,
  type Database,
  type MonitorTurn,
  type ReconcileStop,
  type RenewExecution,
  readAgentRow,
  recordNativeSkillLoads,
} from "./controller-types";
import { bounded, readableError } from "./native-errors";
import {
  confirmSettledOpenCodeInput,
  createOpenCodeClient,
  interruptOpenCodeSession,
  isOpenCodeObservationTransportError,
  observeOpenCodeWork,
  readOpenCodeInputMessages,
} from "./opencode-adapter";
import { createActivityWake } from "./opencode-events";
import { checkTerminalOpenCodeInbox } from "./opencode-helpers";
import { createChangeAgentTransport } from "./transport";
import {
  captureTerminalOutcome,
  type classifyAgentTurn,
  validateTerminalMessages,
} from "./turn-lifecycle";

export type AgentMonitorDeps = {
  database: Database;
  hub: RuntimeHub;
  browser: AgentBrowser | undefined;
  turns: AgentTurnStore;
  admission: AgentAdmission;
  usageJournal: AgentUsageJournal;
  archives: AgentSessionArchives;
  candidates: AgentCandidates;
  stop: AgentStop;
  activity: AgentActivity;
  renewExecution: RenewExecution;
  reconcileStop: ReconcileStop;
};

type AgentIntent = Awaited<ReturnType<AgentAdmission["intent"]>>;
type TerminalCheckpoint = NonNullable<
  Awaited<ReturnType<AgentAdmission["terminalObservation"]>>["terminal"]
>;
type ObservedWork = Awaited<ReturnType<typeof observeOpenCodeWork>>;
type OpenCodeClient = ReturnType<typeof createOpenCodeClient>;
type TurnOutcome = ReturnType<typeof classifyAgentTurn>;

export function createAgentMonitor(deps: AgentMonitorDeps): {
  monitor: MonitorTurn;
  isMonitoring(turnID: string): boolean;
} {
  const {
    database,
    hub,
    browser,
    turns,
    admission,
    usageJournal,
    archives,
    candidates,
    stop,
    activity,
    renewExecution,
    reconcileStop,
  } = deps;
  const monitors = new Set<string>();

  async function handleOwnershipRefusal(changeID: string, turnID: string, ownerToken: string) {
    const [current] = await database.client<
      { ownerExpiresAt: string | null; observedAt: string; expired: boolean }[]
    >`WITH observation AS MATERIALIZED (SELECT clock_timestamp() AS at)
      SELECT turn.owner_expires_at::text AS "ownerExpiresAt",
        observation.at::text AS "observedAt",
        COALESCE(turn.owner_expires_at <= observation.at,false) AS expired
      FROM kabiro.agent_turn turn CROSS JOIN observation
      WHERE turn.id=${turnID} AND turn.change_id=${changeID}
        AND turn.owner_token=${ownerToken} AND turn.state='running'`;
    // A completed Stop or another owner is not a new Stop request. Actual
    // revoked execution is fenced before asking the engine to settle.
    if (current) {
      console.warn("[kabiro] Coding ownership renewal refused", {
        turnID,
        changeID,
        ownerExpiresAt: current.ownerExpiresAt,
        observedAt: current.observedAt,
        expired: current.expired,
      });
      await stop.persist(changeID, "authority-loss");
      activity.run(reconcileStop(changeID));
    }
  }

  async function verifyTerminalCheckpoint(
    ctx: StepContext,
    checkpoint: TerminalCheckpoint,
    work: ObservedWork,
    messagesData: Awaited<ReturnType<typeof readOpenCodeInputMessages>>["data"],
  ): Promise<
    { status: "continue" } | { status: "return" } | { status: "outcome"; outcome: TurnOutcome }
  > {
    const { client, intent, sessionID, turnID, ownerToken } = ctx;
    let outcome = validateTerminalMessages(checkpoint, intent, messagesData);
    if (
      work.unknownShell ||
      work.shells.some(
        (shell) =>
          !checkpoint.shells.some(
            (recorded) =>
              recorded.id === shell.id && recorded.sessionID === shell.metadata.sessionID,
          ),
      )
    )
      throw new Error("Terminal cleanup found an unknown or newly created native shell");
    await checkTerminalOpenCodeInbox(client, sessionID, checkpoint.shells);
    if (work.running) {
      // Only the checkpoint phase may interrupt post-terminal native
      // wakeups: its relay fence prevents further provider admission.
      if (!(await renewExecution(turnID, ownerToken))) return { status: "continue" };
      if ((await interruptOpenCodeSession(client, sessionID)) === "unconfirmed")
        throw new Error("OpenCode finished but its background shell cleanup is unconfirmed");
      await checkTerminalOpenCodeInbox(client, sessionID, checkpoint.shells, true);
      // Confirm through fresh execution/history reads on the next loop.
      return { status: "continue" };
    }
    await checkTerminalOpenCodeInbox(client, sessionID, checkpoint.shells, true);
    if (!(await confirmSettledOpenCodeInput(client, sessionID, intent.promptID)))
      throw new Error("OpenCode terminal input and its execution tree are not settled");
    // A new input can have been promoted during cleanup. Quiescence
    // alone does not establish that the exact input still owns history.
    const settledMessages = await readOpenCodeInputMessages(
      client,
      sessionID,
      intent.promptID,
      AbortSignal.any([activity.signal, AbortSignal.timeout(5_000)]),
    );
    outcome = validateTerminalMessages(checkpoint, intent, settledMessages.data);
    if (!(await confirmSettledOpenCodeInput(client, sessionID, intent.promptID)))
      throw new Error("OpenCode work changed during the terminal history confirmation");
    return activity.isClosed() ? { status: "return" } : { status: "outcome", outcome };
  }

  const workingSessionWhere = (changeID: string, turnID: string, activeInboxID: string | null) =>
    and(
      eq(change.id, changeID),
      eq(change.sessionState, "working"),
      eq(change.sessionActiveTurnId, turnID),
      expression`(${change.meta}->>'sessionActiveInboxId') = ${activeInboxID}::text`,
    );

  type StepContext = {
    client: OpenCodeClient;
    intent: AgentIntent;
    changeID: string;
    userID: string;
    turnID: string;
    ownerToken: string;
    session: AgentRow;
    sessionID: string;
  };

  async function settleFailedTurn(
    changeID: string,
    turnID: string,
    ownerToken: string,
    activeInboxID: string | null,
    error: unknown,
  ) {
    await usageJournal.settle(turnID, "failed");
    const summary = bounded(readableError(error), 2_000);
    await turns.settle(turnID, ownerToken, "failed", summary);
    const failedSession = await database.db
      .update(change)
      .set({
        sessionState: "failed",
        meta: expression`${change.meta} || jsonb_build_object('sessionLastError', ${summary}::text)`,
        sessionUpdatedAt: expression`now()`,
      })
      .where(
        and(
          workingSessionWhere(changeID, turnID, activeInboxID),
          exists(
            database.db
              .select({ id: agentTurn.id })
              .from(agentTurn)
              .where(and(eq(agentTurn.id, turnID), eq(agentTurn.state, "failed"))),
          ),
        ),
      )
      .returning({ id: change.id });
    if (failedSession.length > 0) await notifyChangeById(database.db, changeID);
  }

  async function settleSucceededTurn(ctx: StepContext, summaryText?: string) {
    const { changeID, turnID, ownerToken, session, sessionID, intent, client } = ctx;
    if (!(await confirmSettledOpenCodeInput(client, sessionID, intent.promptID)))
      throw new Error(
        "OpenCode reported a final answer but its execution tree or queued input is not settled",
      );
    // Shutdown can start during the final native settlement reads.
    // Join that observation without publishing its late result.
    if (activity.isClosed()) return;
    await usageJournal.settle(turnID, "completed");
    const reviewTurn = await turns.get(turnID);
    if (reviewTurn?.authority.mode === "build" && reviewTurn.authority.review) {
      await browser?.finishTurnRecording(turnID, ownerToken, activity.signal);
      const reviewID = reviewTurn.authority.review.reviewId;
      const [review] = await database.db
        .select({ result: candidateReview.result })
        .from(candidateReview)
        .where(and(eq(candidateReview.id, reviewID), eq(candidateReview.turnId, turnID)));
      const parsed = candidateReviewResultInput.safeParse(review?.result);
      const result = parsed.success ? parsed.data : null;
      const summary =
        result?.summary ??
        "Independent review ended without an accepted report. This candidate remains unverified.";
      const settled = await turns.settle(
        turnID,
        ownerToken,
        "completed",
        bounded(summary, 2_000),
        async (sql) => {
          const db = drizzleTransaction(sql);
          await db
            .update(candidateReview)
            .set({ state: result?.verdict ?? "incomplete", completedAt: expression`now()` })
            .where(
              and(
                eq(candidateReview.id, reviewID),
                eq(candidateReview.turnId, turnID),
                inArray(candidateReview.state, ["pending", "running"]),
              ),
            );
          await db
            .update(change)
            .set({
              sessionState: "committed",
              meta: expression`${change.meta} || jsonb_build_object(
                'sessionActiveInboxId', NULL::text,
                'sessionLastError', NULL::text
              )`,
              sessionUpdatedAt: expression`now()`,
            })
            .where(workingSessionWhere(changeID, turnID, session.activeInboxID));
          await notifyChangeById(sql, changeID);
        },
      );
      if (!settled)
        throw new CommandError("conflict", "Review no longer owns this exact candidate");
      activity.notifyActivity(changeID);
      activity.run(archives.savePending());
      return;
    }
    const settled = await turns.settle(
      turnID,
      ownerToken,
      "completed",
      summaryText
        ? bounded(`Agent reports completion: ${summaryText}`, 2_000)
        : "OpenCode ended this Build turn. Source submission and independent Verification are separate steps; Delivery still requires approval.",
      async (sql) => {
        const accepted = await drizzleTransaction(sql)
          .update(change)
          .set({
            sessionState: "waiting",
            meta: expression`${change.meta} || jsonb_build_object('sessionActiveInboxId', NULL::text)`,
            sessionUpdatedAt: expression`now()`,
          })
          .where(workingSessionWhere(changeID, turnID, session.activeInboxID))
          .returning({ id: change.id });
        if (!accepted[0])
          throw new CommandError("conflict", "Build outcome no longer owns this session");
        await candidates.assertCommitAuthority(sql, turnID);
        await notifyChangeById(sql, changeID);
      },
    );
    if (!settled)
      throw new CommandError("conflict", "Build outcome no longer owns its current authority");
    activity.notifyActivity(changeID);
    activity.run(archives.savePending());
    await candidates.commitTurn(turnID);
  }

  async function verifyMonitorSession(
    changeID: string,
    turnID: string,
    ownerToken: string,
    lastObservedAt: number,
  ): Promise<
    | { status: "stop" }
    | { status: "wait" }
    | { status: "observe"; session: AgentRow; sessionID: string }
  > {
    const session = await readAgentRow(database, changeID);
    if (!session?.sessionID || session.activeTurnID !== turnID) return { status: "stop" };
    if (session.state === "stopped") {
      activity.run(reconcileStop(changeID));
      return { status: "stop" };
    }
    if (session.state !== "working") return { status: "stop" };
    if (!(await renewExecution(turnID, ownerToken))) {
      await handleOwnershipRefusal(changeID, turnID, ownerToken);
      return { status: "stop" };
    }
    const latestSession = await readAgentRow(database, changeID);
    if (latestSession?.state !== "working" || latestSession.activeTurnID !== turnID)
      return { status: "stop" };
    if (["failed", "stopped", "cleanup-failed"].includes(session.runtimeState)) {
      throw new Error("The Ticket Workspace stopped during implementation");
    }
    // Ownership renewal is not evidence that the admitted execution is
    // observable. Keep this deadline outside the transport retry catch.
    if (performance.now() - lastObservedAt >= nativeLifecycleWindowMS)
      throw new Error(
        "OpenCode execution could not be observed within the recovery window; its outcome is uncertain",
      );
    if (!hub.connected(session.runtimeAttemptID) || session.runtimeState !== "ready")
      return { status: "wait" };
    return { status: "observe", session, sessionID: session.sessionID };
  }

  async function settleObservedOutcome(outcome: TurnOutcome, ctx: StepContext): Promise<boolean> {
    // History can observe a terminal outcome after the earlier log watermark.
    // Drain again before settlement so the last paid step cannot be missed.
    if (outcome.state === "failed" || outcome.state === "succeeded")
      await usageJournal.drain(ctx.turnID, ctx.client, ctx.sessionID);
    if (outcome.state === "failed") {
      await settleFailedTurn(
        ctx.changeID,
        ctx.turnID,
        ctx.ownerToken,
        ctx.session.activeInboxID,
        outcome.error,
      );
      return true;
    }
    if (outcome.state === "succeeded") {
      await settleSucceededTurn(ctx);
      return true;
    }
    return false;
  }

  async function observeSessionStep(
    ctx: StepContext,
    state: { inactiveObservations: number; lastObservedAt: number },
  ): Promise<"continue" | "return" | "sleep"> {
    const { client, intent, turnID, ownerToken, session, sessionID } = ctx;
    // Sample before native work/history. Relay dispatch advances this
    // epoch under the same Turn lock used to persist the checkpoint.
    const terminalObservation = await admission.terminalObservation(intent);
    const work = await observeOpenCodeWork(client, sessionID);
    const [, messages] = await Promise.all([
      usageJournal.drain(turnID, client, sessionID, work.sessionIDs),
      readOpenCodeInputMessages(
        client,
        sessionID,
        intent.promptID,
        AbortSignal.any([activity.signal, AbortSignal.timeout(5_000)]),
      ),
    ]);
    // Successful long-running inference needs no new tokens or terminal
    // answer: a complete work/history observation renews this window.
    state.lastObservedAt = performance.now();
    await recordNativeSkillLoads(
      database,
      turns,
      turnID,
      ownerToken,
      session.activeInboxID,
      messages.data,
    );
    const checkpoint = terminalObservation.terminal;
    if (!checkpoint) {
      const captured = captureTerminalOutcome(
        intent,
        messages.data,
        work,
        terminalObservation.epoch,
      );
      if (captured) {
        // Persist before any interrupt/removal. A concurrent inference
        // admission makes the observation stale and requires a new read.
        await admission.checkpointTerminal(intent, ownerToken, captured);
        return "continue";
      }
    }
    let outcome: TurnOutcome = { state: "pending" };
    if (checkpoint) {
      const verified = await verifyTerminalCheckpoint(ctx, checkpoint, work, messages.data);
      if (verified.status !== "outcome") return verified.status;
      outcome = verified.outcome;
    }
    if (activity.isClosed()) return "return";
    if (await settleObservedOutcome(outcome, ctx)) return "return";
    // A single active/history pair can straddle upstream promotion or
    // completion. A second inactive observation, one interval later,
    // cannot justify renewing a stranded turn indefinitely. Keep the
    // result uncertain and require explicit recovery, never paid replay.
    state.inactiveObservations = work.running ? 0 : state.inactiveObservations + 1;
    if (state.inactiveObservations >= 2)
      throw new Error(
        "OpenCode has no active execution or terminal outcome for the recorded input; recovery requires an explicit decision",
      );
    return "sleep";
  }

  function isRecoverableObservationError(attemptID: string, cause: unknown) {
    const error = cause instanceof Error ? cause.message : "OpenCode status failed";
    return (
      !hub.connected(attemptID) ||
      isOpenCodeObservationTransportError(cause) ||
      error.includes("timed out")
    );
  }

  async function observeStepSafely(
    ctx: StepContext,
    state: { inactiveObservations: number; lastObservedAt: number },
  ): Promise<"continue" | "return" | "sleep"> {
    try {
      return await observeSessionStep(ctx, state);
    } catch (cause) {
      // These are read-only observations of the recorded execution. Losing
      // one response is not a lost prompt receipt and must not fence a live
      // turn. Renewal and Stop checks still run before the next observation.
      if (!isRecoverableObservationError(ctx.session.runtimeAttemptID, cause)) throw cause;
      return "sleep";
    }
  }

  async function runMonitorLoop(
    client: OpenCodeClient,
    intent: AgentIntent,
    initialAttemptID: string,
    changeID: string,
    userID: string,
    turnID: string,
    ownerToken: string,
    wake: ReturnType<typeof createActivityWake>,
  ) {
    const state = { inactiveObservations: 0, lastObservedAt: performance.now() };
    while (!activity.isClosed()) {
      const revision = wake.revision();
      const check = await verifyMonitorSession(changeID, turnID, ownerToken, state.lastObservedAt);
      if (check.status === "stop") return;
      if (check.status === "wait") {
        await Bun.sleep(1_000);
        continue;
      }
      const { session, sessionID } = check;
      if (session.runtimeAttemptID !== initialAttemptID) return;
      const step = await observeStepSafely(
        { client, intent, changeID, userID, turnID, ownerToken, session, sessionID },
        state,
      );
      if (step === "continue") continue;
      if (step === "return") return;
      if (state.inactiveObservations) await Bun.sleep(1_000);
      else await wake.wait(revision, 15_000);
      if (!activity.isClosed()) await Bun.sleep(100);
    }
  }

  async function monitor(changeID: string, userID: string, turnID: string, ownerToken: string) {
    if (activity.isClosed() || monitors.has(turnID)) return;
    monitors.add(turnID);
    const wake = createActivityWake(activity.signal);
    let detach: (() => void) | undefined;
    try {
      const intent = await admission.intent(turnID);
      const initial = await readAgentRow(database, changeID);
      if (!initial?.sessionID) return;
      const client = createOpenCodeClient(
        createChangeAgentTransport(database, hub, initial.runtimeAttemptID, turnID, ownerToken),
      );
      detach = activity.subscribeAttemptEvents(initial.runtimeAttemptID, (type) => {
        // Token deltas update the panel, not durable usage/settlement reads.
        if (!type.endsWith(".delta") && type !== "session.tool.progress") wake.notify();
      });
      await runMonitorLoop(
        client,
        intent,
        initial.runtimeAttemptID,
        changeID,
        userID,
        turnID,
        ownerToken,
        wake,
      );
    } finally {
      detach?.();
      wake.dispose();
      await browser?.closeTurn(turnID);
      monitors.delete(turnID);
      activity.notifyActivity(changeID);
    }
  }

  return {
    monitor,
    isMonitoring: (turnID: string) => monitors.has(turnID),
  };
}

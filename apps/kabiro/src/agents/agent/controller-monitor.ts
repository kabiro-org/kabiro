import { and, eq, exists, sql as expression, inArray, ne } from "drizzle-orm";
import { notifyChangeById } from "#db/invalidation";
import { agentTurn, candidateReview, change } from "#db/schema";
import type { AgentTurnRecord } from "#domain/agent-execution";
import { candidateReviewResultInput } from "#domain/review";
import { nativeLifecycleWindowMS } from "#domain/runtime";
import type { RuntimeHub } from "../../coding/runtime/api";
import { CommandError } from "../../shared/command-error";
import {
  type AgentActivity,
  type AgentAdmission,
  type AgentBrowser,
  type AgentCandidates,
  type AgentIntent,
  type AgentRow,
  type AgentSessionArchives,
  type AgentStop,
  type AgentTurnStore,
  type AgentUsageJournal,
  bounded,
  classifyAgentTurn,
  type Database,
  failTurnSession,
  markSessionFailedIn,
  type ObserveTurn,
  type ObserveTurnOptions,
  prepareOpenCodeTurnSession,
  readAgentRow,
  readableError,
  readCurrentChange,
  workingChangeSet,
} from "./controller-types";
import {
  createActivityWake,
  createAttemptOpenCodeClient,
  isOpenCodeObservationTransportError,
  observeOpenCodeWork,
  promptRecordedOpenCodeInput,
  readOpenCodeInputMessages,
} from "./opencode-adapter";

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
};

type ObserveContext = {
  client: ReturnType<typeof createAttemptOpenCodeClient>;
  changeID: string;
  turnID: string;
  promptID: string;
  attemptID: string;
  signal: AbortSignal;
  phase: "recover" | "monitor";
  inactiveObservations: number;
  queueWakeRequested: boolean;
  recovery?: { owned: AgentTurnRecord; intent: AgentIntent };
};

const OBSERVATION_WINDOW_EXPIRED =
  "OpenCode execution could not be observed within the recovery window. Send a new message to retry.";

export function createAgentMonitor(deps: AgentMonitorDeps): {
  observeTurn: ObserveTurn;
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
  } = deps;
  const monitors = new Set<string>();
  const workingWhere = (changeID: string, turnID: string) =>
    and(
      eq(change.id, changeID),
      eq(change.sessionState, "working"),
      eq(change.sessionActiveTurnId, turnID),
    );

  async function settleSucceededTurn(ctx: ObserveContext, session: AgentRow) {
    if (activity.isClosed()) return;
    const { changeID, turnID, signal } = ctx;
    await usageJournal.settle(turnID);
    const reviewTurn = await turns.get(turnID);
    const reviewAuthority =
      reviewTurn?.authority.mode === "build" ? reviewTurn.authority.review : undefined;
    let summary =
      "OpenCode ended this Build turn. Source submission and independent Verification are separate steps; Delivery still requires approval.";
    let reviewResult: ReturnType<typeof candidateReviewResultInput.parse> | null = null;
    if (reviewAuthority) {
      await browser?.finishTurnRecording(turnID, signal);
      const [review] = await database.db
        .select({ result: candidateReview.result })
        .from(candidateReview)
        .where(
          and(eq(candidateReview.id, reviewAuthority.reviewId), eq(candidateReview.turnId, turnID)),
        );
      const parsed = candidateReviewResultInput.safeParse(review?.result);
      reviewResult = parsed.success ? parsed.data : null;
      summary = bounded(
        reviewResult?.summary ??
          "Independent review ended without an accepted report. This candidate remains unverified.",
        2_000,
      );
    }
    const settled = await turns.settle(turnID, "completed", summary, async (tx) => {
      if (reviewAuthority)
        await tx
          .update(candidateReview)
          .set({ state: reviewResult?.verdict ?? "incomplete", completedAt: expression`now()` })
          .where(
            and(
              eq(candidateReview.id, reviewAuthority.reviewId),
              eq(candidateReview.turnId, turnID),
              inArray(candidateReview.state, ["pending", "running"]),
            ),
          );
      const [accepted] = await tx
        .update(change)
        .set({
          sessionState: reviewAuthority ? "committed" : "waiting",
          ...(reviewAuthority
            ? {
                meta: expression`${change.meta} || jsonb_build_object('sessionLastError', NULL::text)`,
              }
            : {}),
          sessionUpdatedAt: expression`now()`,
        })
        .where(workingWhere(changeID, turnID))
        .returning({ id: change.id });
      if (!reviewAuthority && !accepted)
        throw new CommandError("conflict", "Build outcome no longer owns this session");
      await notifyChangeById(tx, changeID);
    });
    if (!settled)
      throw new CommandError(
        "conflict",
        reviewAuthority
          ? "Review no longer owns this exact candidate"
          : "Build outcome no longer owns its current authority",
      );
    activity.notifyActivity(changeID);
    if (session.sessionID && session.runtimeAttemptID)
      activity.run(
        archives.snapshotTurn(
          {
            changeID,
            turnID,
            runtimeAttemptID: session.runtimeAttemptID,
            sessionID: session.sessionID,
          },
          reviewTurn?.command.contextId ?? null,
        ),
      );
    if (!reviewAuthority) await candidates.commitTurn(turnID);
  }

  async function handleObservedMessages(
    ctx: ObserveContext,
    work: Awaited<ReturnType<typeof observeOpenCodeWork>>,
    orphanedShells: boolean,
    messages: Awaited<ReturnType<typeof readOpenCodeInputMessages>>,
    session: AgentRow,
  ): Promise<"continue" | "done" | null> {
    if (!work.running) {
      const outcome = classifyAgentTurn(messages.data, ctx.promptID, false);
      if (activity.isClosed()) return "done";
      if (outcome.state === "failed") {
        await usageJournal.settle(ctx.turnID);
        const summary = bounded(readableError(outcome.error), 2_000);
        await turns.settle(ctx.turnID, "failed", summary, undefined, (sql) =>
          markSessionFailedIn(sql, ctx.changeID, summary, workingWhere(ctx.changeID, ctx.turnID)),
        );
        return "done";
      }
      if (outcome.state === "succeeded") {
        await settleSucceededTurn(ctx, session);
        return "done";
      }
      return null;
    }
    if (
      orphanedShells &&
      classifyAgentTurn(messages.data, ctx.promptID, false).state !== "pending"
    ) {
      await Promise.all(
        work.shells.map((shell) =>
          ctx.client.shell.remove(
            { id: shell.id, location: work.location },
            { signal: AbortSignal.timeout(5_000) },
          ),
        ),
      );
      return "continue";
    }
    return null;
  }

  async function checkRecoverStep(ctx: ObserveContext, lastObservedAt: number) {
    if (!ctx.recovery) return { status: "stop" as const };
    const { owned, intent } = ctx.recovery;
    const [session, current] = await Promise.all([
      readAgentRow(database, ctx.changeID),
      readCurrentChange(database, ctx.changeID),
    ]);
    const ownedRuntime =
      session?.activeTurnID === ctx.turnID &&
      session.state !== "stopped" &&
      session.sessionID === intent.sessionID &&
      Boolean(intent.attemptID) &&
      session.runtimeAttemptID === intent.attemptID &&
      current.runtimeAttemptID === intent.attemptID;
    if (!ownedRuntime || !session || !intent.attemptID)
      throw new Error("Recorded OpenCode work no longer owns this session and runtime generation");
    if (["failed", "stopped"].includes(current.runtimeState ?? ""))
      throw new Error("Recorded OpenCode runtime is no longer running");
    if (performance.now() - lastObservedAt >= nativeLifecycleWindowMS)
      throw new Error(OBSERVATION_WINDOW_EXPIRED);
    if (owned.authority.mode !== "build") return { status: "stop" as const };
    return current.runtimeState === "ready" && hub.connected(intent.attemptID)
      ? { status: "observe" as const, session, sessionID: intent.sessionID }
      : { status: "wait" as const };
  }

  async function checkMonitorStep(ctx: ObserveContext, lastObservedAt: number) {
    const session = await readAgentRow(database, ctx.changeID);
    if (!session?.sessionID || session.activeTurnID !== ctx.turnID)
      return { status: "stop" as const };
    if (session.state === "stopped") {
      activity.run(
        stop
          .confirm(ctx.changeID)
          .catch(() => {})
          .finally(() => activity.notifyActivity(ctx.changeID)),
      );
      return { status: "stop" as const };
    }
    if (session.state !== "working") return { status: "stop" as const };
    if (["failed", "stopped"].includes(session.runtimeState))
      throw new Error("The Ticket Workspace stopped during implementation");
    if (performance.now() - lastObservedAt >= nativeLifecycleWindowMS)
      throw new Error(OBSERVATION_WINDOW_EXPIRED);
    if (!hub.connected(session.runtimeAttemptID) || session.runtimeState !== "ready")
      return { status: "wait" as const };
    return session.runtimeAttemptID === ctx.attemptID
      ? { status: "observe" as const, session, sessionID: session.sessionID }
      : { status: "stop" as const };
  }

  async function observeRecoverStep(
    ctx: ObserveContext,
    session: AgentRow,
    sessionID: string,
    attachEvents: (attemptID: string) => void,
    markObserved: () => void,
  ): Promise<"continue" | "done" | "sleep"> {
    const recovery = ctx.recovery;
    if (!recovery) return "done";
    const { owned, intent } = recovery;
    if (owned.authority.mode !== "build") return "done";
    await prepareOpenCodeTurnSession({
      client: ctx.client,
      intent,
      browser,
      turnID: ctx.turnID,
      isReview: Boolean(owned.authority.review),
      afterConfirm: () => usageJournal.drain(ctx.turnID, ctx.client, sessionID),
    });
    const [work, messages] = await Promise.all([
      observeOpenCodeWork(ctx.client, sessionID),
      readOpenCodeInputMessages(
        ctx.client,
        sessionID,
        ctx.promptID,
        AbortSignal.any([ctx.signal, AbortSignal.timeout(5_000)]),
      ),
    ]);
    markObserved();
    if (!messages.data.some((m) => m.type === "user" && m.id === ctx.promptID)) {
      await usageJournal.prepare(ctx.turnID);
      const admitted = await promptRecordedOpenCodeInput(ctx.client, intent, false);
      if (admitted.state === "queued" && !ctx.queueWakeRequested) {
        await promptRecordedOpenCodeInput(ctx.client, intent, true);
        ctx.queueWakeRequested = true;
        return "continue";
      }
      return "sleep";
    }
    if (
      classifyAgentTurn(messages.data, ctx.promptID, work.running).state === "pending" &&
      !work.running
    )
      throw new Error(
        "Recorded OpenCode input is retained, but no running or completed outcome can be established; no inference was repeated",
      );
    const rows = await database.db
      .update(change)
      .set(workingChangeSet())
      .where(
        and(
          eq(change.id, ctx.changeID),
          eq(change.sessionActiveTurnId, ctx.turnID),
          ne(change.sessionState, "stopped"),
          eq(change.opencodeSessionId, sessionID),
          eq(change.sessionRuntimeAttemptId, ctx.attemptID),
          exists(
            database.db
              .select({ id: agentTurn.id })
              .from(agentTurn)
              .where(and(eq(agentTurn.id, ctx.turnID), eq(agentTurn.state, "running"))),
          ),
        ),
      )
      .returning({ id: change.id });
    if (rows.length !== 1) return "done";
    await notifyChangeById(database.db, ctx.changeID);
    ctx.phase = "monitor";
    attachEvents(ctx.attemptID);
    const orphanedShells = !work.sessionsRunning && !work.unknownShell && work.shells.length > 0;
    return (await handleObservedMessages(ctx, work, orphanedShells, messages, session)) ?? "sleep";
  }

  async function observeMonitorStep(
    ctx: ObserveContext,
    session: AgentRow,
    sessionID: string,
    markObserved: () => void,
  ): Promise<"continue" | "done" | "sleep"> {
    const work = await observeOpenCodeWork(ctx.client, sessionID);
    const orphanedShells = !work.sessionsRunning && !work.unknownShell && work.shells.length > 0;
    const [, messages] = await Promise.all([
      usageJournal.drain(ctx.turnID, ctx.client, sessionID, work.sessionIDs),
      !work.running || orphanedShells
        ? readOpenCodeInputMessages(
            ctx.client,
            sessionID,
            ctx.promptID,
            AbortSignal.any([ctx.signal, AbortSignal.timeout(5_000)]),
          )
        : Promise.resolve(null),
    ]);
    markObserved();
    if (messages) {
      const decision = await handleObservedMessages(ctx, work, orphanedShells, messages, session);
      if (decision === "done" || decision === "continue") return decision;
    }
    if (activity.isClosed() || ctx.signal.aborted) return "done";
    ctx.inactiveObservations = work.running ? 0 : ctx.inactiveObservations + 1;
    if (ctx.inactiveObservations >= 2)
      throw new Error(
        "OpenCode has no active execution or terminal outcome for the recorded input; recovery requires an explicit decision",
      );
    return "sleep";
  }

  async function runObservationStep(
    ctx: ObserveContext,
    session: AgentRow,
    sessionID: string,
    attachEvents: (attemptID: string) => void,
    markObserved: () => void,
  ): Promise<"continue" | "done" | "sleep"> {
    try {
      return ctx.phase === "recover"
        ? await observeRecoverStep(ctx, session, sessionID, attachEvents, markObserved)
        : await observeMonitorStep(ctx, session, sessionID, markObserved);
    } catch (cause) {
      if (ctx.signal.aborted) return "done";
      const msg = cause instanceof Error ? cause.message : "";
      const transient =
        isOpenCodeObservationTransportError(cause) ||
        (ctx.phase === "monitor" &&
          (!hub.connected(session.runtimeAttemptID) || msg.includes("timed out")));
      if (!transient) throw cause;
      return "sleep";
    }
  }

  async function waitNext(
    ctx: ObserveContext,
    wake: ReturnType<typeof createActivityWake>,
    rev: number,
  ) {
    if (ctx.phase === "recover" || ctx.inactiveObservations) return Bun.sleep(1_000);
    await wake.wait(rev, 10_000);
    if (!activity.isClosed() && !ctx.signal.aborted) await Bun.sleep(250);
  }

  async function runObservation(ctx: ObserveContext) {
    const wake = createActivityWake(ctx.signal);
    let detach: (() => void) | undefined;
    const attachEvents = (attemptID: string) => {
      if (detach) return;
      detach = activity.subscribeAttemptEvents(attemptID, (type) => {
        if (!type.endsWith(".delta") && type !== "session.tool.progress") wake.notify();
      });
    };
    if (ctx.phase === "monitor") attachEvents(ctx.attemptID);
    let lastObservedAt = performance.now();
    const markObserved = () => {
      lastObservedAt = performance.now();
    };
    try {
      while (!activity.isClosed() && !ctx.signal.aborted) {
        const rev = wake.revision();
        const check =
          ctx.phase === "recover"
            ? await checkRecoverStep(ctx, lastObservedAt)
            : await checkMonitorStep(ctx, lastObservedAt);
        if (check.status !== "observe") {
          if (check.status === "stop") return;
          await Bun.sleep(1_000);
          continue;
        }
        const next = await runObservationStep(
          ctx,
          check.session,
          check.sessionID,
          attachEvents,
          markObserved,
        );
        if (next === "done") return;
        if (next === "continue") continue;
        await waitNext(ctx, wake, rev);
      }
    } finally {
      detach?.();
      wake.dispose();
    }
  }

  async function buildContext(
    turnID: string,
    options: ObserveTurnOptions,
    state: { owned: AgentTurnRecord | null; changeID: string | undefined },
  ): Promise<ObserveContext | null> {
    if (options.recover) {
      state.owned = await turns.claimExternalRecovery(turnID);
      if (state.owned?.authority.mode !== "build" || !("changeId" in state.owned.command))
        return null;
      state.changeID = state.owned.command.changeId;
      const intent = await admission.intent(turnID);
      if (!intent.attemptID)
        throw new Error(
          "Recorded OpenCode work no longer owns this session and runtime generation",
        );
      return {
        client: createAttemptOpenCodeClient(hub, intent.attemptID),
        changeID: state.changeID,
        turnID,
        promptID: intent.promptID,
        attemptID: intent.attemptID,
        signal: activity.signal,
        phase: "recover",
        inactiveObservations: 0,
        queueWakeRequested: false,
        recovery: { owned: state.owned, intent },
      };
    }
    const signal = options.signal
      ? AbortSignal.any([activity.signal, options.signal])
      : activity.signal;
    const [promptID, initial] = await Promise.all([
      options.promptID
        ? Promise.resolve(options.promptID)
        : database.db
            .select({ promptID: agentTurn.codingPromptId })
            .from(agentTurn)
            .where(eq(agentTurn.id, turnID))
            .limit(1)
            .then((rows) => {
              const id = rows[0]?.promptID;
              if (!id) throw new Error("Coding turn prompt identity is unavailable");
              return id;
            }),
      readAgentRow(database, options.changeID),
    ]);
    if (!initial?.sessionID) return null;
    return {
      client: createAttemptOpenCodeClient(hub, initial.runtimeAttemptID),
      changeID: options.changeID,
      turnID,
      promptID,
      attemptID: initial.runtimeAttemptID,
      signal,
      phase: "monitor",
      inactiveObservations: 0,
      queueWakeRequested: false,
    };
  }

  async function observeTurn(turnID: string, options: ObserveTurnOptions) {
    if (activity.isClosed() || monitors.has(turnID)) return;
    monitors.add(turnID);
    const state: { owned: AgentTurnRecord | null; changeID: string | undefined } = {
      owned: null,
      changeID: options.recover ? undefined : options.changeID,
    };
    try {
      const ctx = await buildContext(turnID, options, state);
      if (ctx) await runObservation(ctx);
    } catch (cause) {
      if (options.recover)
        await failTurnSession(
          { database, turns, isClosed: activity.isClosed },
          turnID,
          state.owned,
          cause,
        );
      else throw cause;
    } finally {
      await browser?.closeTurn(turnID);
      monitors.delete(turnID);
      if (state.changeID) activity.notifyActivity(state.changeID);
    }
  }

  return { observeTurn, isMonitoring: (turnID: string) => monitors.has(turnID) };
}

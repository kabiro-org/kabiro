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
} from "drizzle-orm";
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
  markSessionFailedIn,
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

export function createStopReconciler(deps: {
  database: Database;
  stop: AgentStop;
  activity: AgentActivity;
}): ReconcileStop {
  const { database, stop, activity } = deps;
  const stopping = new Set<string>();
  const readyStops = new Set<string>();

  async function reconcileStop(changeID: string, runtimeReady = false, expectedStopID?: string) {
    if (activity.isClosed()) return;
    const target = await readAgentRow(database, changeID);
    if (
      activity.isClosed() ||
      !target?.stopPending ||
      !target.stopID ||
      (expectedStopID && target.stopID !== expectedStopID)
    ) {
      return;
    }
    const stopID = target.stopID;
    if (stopping.has(stopID)) {
      if (runtimeReady) readyStops.add(stopID);
      return;
    }
    stopping.add(stopID);
    try {
      let confirmed = false;
      try {
        confirmed = await stop.confirm(changeID, stopID);
      } catch {
        // Keep admission blocked until persisted Stop is confirmed.
      }
      if (!confirmed && !activity.isClosed()) {
        await stop.recordUnconfirmed(changeID, {
          stopID,
          attemptID: target.runtimeAttemptID,
          sessionID: target.sessionID,
        });
      }
    } finally {
      stopping.delete(stopID);
      if (readyStops.delete(stopID) && !activity.isClosed()) {
        activity.run(reconcileStop(changeID, false, stopID));
      }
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

export function createAgentRecovery(deps: AgentRecoveryDeps) {
  const {
    database,
    hub,
    browser,
    turns,
    admission,
    usageJournal,
    archives,
    activity,
    renewExecution,
    reconcileStop,
    monitor,
    execute,
    isMonitoring,
    isStarting,
  } = deps;
  const candidates = deps.candidates ?? createAgentCandidates(database, hub, activity.isClosed);
  const recovering = new Set<string>();

  async function claimTurnForRecovery(turnID: string): Promise<AgentTurnRecord | null> {
    for (let attempt = 0; attempt < 35 && !activity.isClosed(); attempt += 1) {
      const owned = await turns.claimExternalRecovery(turnID);
      if (owned) return owned;
      const current = await turns.get(turnID);
      if (
        !current ||
        !("changeId" in current.command) ||
        !["dispatching", "running", "uncertain"].includes(current.state)
      ) {
        return null;
      }
      const remainingMs = current.ownerExpiresAt
        ? Date.parse(current.ownerExpiresAt) - Date.now()
        : 0;
      if (remainingMs <= 0) return turns.claimExternalRecovery(turnID);
      await Bun.sleep(Math.min(remainingMs + 50, 1_000));
    }
    return null;
  }

  async function restoreWorkingSession(
    changeID: string,
    turnID: string,
    ownerToken: string,
    attemptID: string,
    sessionID: string,
    promptID: string,
  ): Promise<boolean> {
    const rows = await database.db
      .update(changeTable)
      .set({
        sessionState: "working",
        meta: expression`${changeTable.meta} || jsonb_build_object('sessionActiveInboxId', ${promptID}::text, 'sessionLastError', NULL::text)`,
        sessionUpdatedAt: expression`now()`,
      })
      .where(
        and(
          eq(changeTable.id, changeID),
          eq(changeTable.sessionActiveTurnId, turnID),
          ne(changeTable.sessionState, "stopped"),
          eq(changeTable.opencodeSessionId, sessionID),
          eq(changeTable.sessionRuntimeAttemptId, attemptID),
          exists(
            database.db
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
          ),
        ),
      )
      .returning({ id: changeTable.id });
    if (rows.length === 1) await notifyChangeById(database.db, changeID);
    return rows.length === 1;
  }

  async function reconcileObserved(
    owned: AgentTurnRecord,
    intent: Awaited<ReturnType<AgentAdmission["intent"]>>,
    changeID: string,
    turnID: string,
    ownerToken: string,
    attemptID: string,
    client: ReturnType<typeof createOpenCodeClient>,
    work: Awaited<ReturnType<typeof observeOpenCodeWork>>,
    messages: Awaited<ReturnType<typeof readOpenCodeInputMessages>>,
    state: { queueWakeRequested: boolean },
  ): Promise<"continue" | "sleep" | "done"> {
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
    const input = messages.data.find((m) => m.type === "user" && m.id === intent.promptID);
    if (!input) {
      if (!(await turns.validateExecution(turnID, ownerToken))) {
        throw new CommandError("conflict", "Build authority changed before queue admission");
      }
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
    if (!(await turns.validateExecution(turnID, ownerToken))) {
      throw new CommandError("conflict", "Build authority changed before restoring execution");
    }
    const outcome = classifyAgentTurn(messages.data, intent.promptID, work.running);
    if (outcome.state === "pending" && !work.running) {
      throw new Error(
        "Recorded OpenCode input is retained, but no running or completed outcome can be established; no inference was repeated",
      );
    }
    if (
      await restoreWorkingSession(
        changeID,
        turnID,
        ownerToken,
        attemptID,
        intent.sessionID,
        intent.promptID,
      )
    ) {
      await monitor(changeID, owned.command.createdBy, turnID, ownerToken);
    }
    return "done";
  }

  async function checkRecoveryReady(
    changeID: string,
    turnID: string,
    ownerToken: string,
    intent: Awaited<ReturnType<AgentAdmission["intent"]>>,
    lastObservedAt: number,
  ): Promise<string | null> {
    if (!(await turns.renew(turnID, ownerToken))) {
      throw new CommandError("conflict", "Build authority changed before external recovery");
    }
    const [session, current] = await Promise.all([
      readAgentRow(database, changeID),
      readCurrentChange(database, changeID),
    ]);
    if (
      !session ||
      session.activeTurnID !== turnID ||
      session.state === "stopped" ||
      session.sessionID !== intent.sessionID ||
      !intent.attemptID ||
      session.runtimeAttemptID !== intent.attemptID ||
      current.runtimeAttemptID !== intent.attemptID
    ) {
      throw new Error("Recorded OpenCode work no longer owns this session and runtime generation");
    }
    if (["failed", "stopped"].includes(current.runtimeState ?? "")) {
      throw new Error("Recorded OpenCode runtime is no longer running");
    }
    if (performance.now() - lastObservedAt >= nativeLifecycleWindowMS) {
      throw new Error(
        "OpenCode execution could not be observed within the recovery window; its outcome is uncertain",
      );
    }
    return current.runtimeState === "ready" && hub.connected(intent.attemptID)
      ? intent.attemptID
      : null;
  }

  async function runRecoveryLoop(
    owned: AgentTurnRecord,
    changeID: string,
    turnID: string,
    ownerToken: string,
    intent: Awaited<ReturnType<AgentAdmission["intent"]>>,
  ) {
    const state = { queueWakeRequested: false };
    let lastObservedAt = performance.now();
    while (!activity.isClosed()) {
      const attemptID = await checkRecoveryReady(
        changeID,
        turnID,
        ownerToken,
        intent,
        lastObservedAt,
      );
      if (!attemptID) {
        await Bun.sleep(1_000);
        continue;
      }
      if (owned.authority.mode !== "build") return;
      const client = createOpenCodeClient(
        createChangeAgentTransport(database, hub, attemptID, turnID, ownerToken),
      );
      let work: Awaited<ReturnType<typeof observeOpenCodeWork>>;
      let messages: Awaited<ReturnType<typeof readOpenCodeInputMessages>>;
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
        await syncOpenCodeTurnGuidance(client, intent, Boolean(owned.authority.review));
        await usageJournal.drain(turnID, client, intent.sessionID);
        [work, messages] = await Promise.all([
          observeOpenCodeWork(client, intent.sessionID),
          readOpenCodeInputMessages(
            client,
            intent.sessionID,
            intent.promptID,
            AbortSignal.any([activity.signal, AbortSignal.timeout(5_000)]),
          ),
        ]);
      } catch (cause) {
        if (!isOpenCodeObservationTransportError(cause)) throw cause;
        await Bun.sleep(1_000);
        continue;
      }
      lastObservedAt = performance.now();
      const step = await reconcileObserved(
        owned,
        intent,
        changeID,
        turnID,
        ownerToken,
        attemptID,
        client,
        work,
        messages,
        state,
      );
      if (step === "done") return;
      if (step === "sleep") await Bun.sleep(1_000);
    }
  }

  async function recoverExternal(turnID: string) {
    if (
      activity.isClosed() ||
      recovering.has(turnID) ||
      isMonitoring(turnID) ||
      isStarting(turnID)
    ) {
      return;
    }
    recovering.add(turnID);
    let owned: AgentTurnRecord | null = null;
    let stopRenewal: (() => Promise<void>) | undefined;
    try {
      owned = await claimTurnForRecovery(turnID);
      if (
        !owned?.ownerToken ||
        owned.authority.mode !== "build" ||
        !("changeId" in owned.command)
      ) {
        return;
      }
      const intent = await admission.intent(turnID);
      stopRenewal = startExecutionRenewal(activity, renewExecution, turnID, owned.ownerToken);
      await runRecoveryLoop(owned, owned.command.changeId, turnID, owned.ownerToken, intent);
    } catch (cause) {
      if (!activity.isClosed() && owned?.ownerToken && "changeId" in owned.command) {
        const changeID = owned.command.changeId;
        const summary = bounded(readableError(cause), 2_000);
        await turns.settle(turnID, owned.ownerToken, "uncertain", summary, undefined, (sql) =>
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
      await stopRenewal?.();
      await browser?.closeTurn(turnID);
      recovering.delete(turnID);
    }
  }

  return {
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
              inArray(agentTurn.state, ["pending", "dispatching", "running", "uncertain"]),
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
        await Promise.all(stopped.map((s) => reconcileStop(s.changeID, true)));
      })();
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
      const stopped = await database.client<{ changeID: string }[]>`
        SELECT session.id AS "changeID" FROM kabiro.change session
        JOIN kabiro.runtime_attempt attempt ON attempt.id=session.session_runtime_attempt_id
        WHERE session.session_stop_pending AND attempt.state IN ('failed','stopped','paused')`;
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

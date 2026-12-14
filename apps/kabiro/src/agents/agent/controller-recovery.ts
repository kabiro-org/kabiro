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
  prepareOpenCodeTurnSession,
  startExecutionRenewal,
} from "./turn-lifecycle";
import type { AgentTurnRecord } from "./turn-record";

export function createStopReconciler(deps: {
  database: Database;
  stop: AgentStop;
  activity: AgentActivity;
}): ReconcileStop {
  return async (changeID: string) => {
    if (!deps.activity.isClosed()) await deps.stop.confirm(changeID).catch(() => {});
  };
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

type RecoveryContext = {
  owned: AgentTurnRecord;
  intent: Awaited<ReturnType<AgentAdmission["intent"]>>;
  changeID: string;
  turnID: string;
  ownerToken: string;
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

  async function restoreWorkingSession(ctx: RecoveryContext, attemptID: string): Promise<boolean> {
    const liveTurn = database.db
      .select({ id: agentTurn.id })
      .from(agentTurn)
      .where(
        and(
          eq(agentTurn.id, ctx.turnID),
          eq(agentTurn.state, "running"),
          eq(agentTurn.ownerToken, ctx.ownerToken),
          gt(agentTurn.ownerExpiresAt, expression`clock_timestamp()`),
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
    if (!(await turns.renew(ctx.turnID, ctx.ownerToken))) {
      throw new CommandError("conflict", "Build authority changed before external recovery");
    }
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

  async function runRecoveryLoop(ctx: RecoveryContext) {
    const state = { queueWakeRequested: false };
    let lastObservedAt = performance.now();
    while (!activity.isClosed()) {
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
        const signal = AbortSignal.any([activity.signal, AbortSignal.timeout(5_000)]);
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
            AbortSignal.any([activity.signal, AbortSignal.timeout(5_000)]),
          ),
        ]);
        lastObservedAt = performance.now();
        const step = await reconcileObserved(ctx, attemptID, client, work, messages, state);
        if (step === "done") return;
        if (step === "sleep") await Bun.sleep(1_000);
      } catch (cause) {
        if (!isOpenCodeObservationTransportError(cause)) throw cause;
        await Bun.sleep(1_000);
      }
    }
  }

  async function recoverExternal(turnID: string) {
    if (activity.isClosed() || recovering.has(turnID) || isMonitoring(turnID) || isStarting(turnID))
      return;
    recovering.add(turnID);
    let owned: AgentTurnRecord | null = null;
    let stopRenewal: (() => Promise<void>) | undefined;
    try {
      owned = await turns.claimExternalRecovery(turnID);
      if (!owned) {
        const pending = await turns.get(turnID);
        if (
          !activity.isClosed() &&
          pending &&
          (pending.state === "dispatching" || pending.state === "running") &&
          pending.ownerExpiresAt
        ) {
          const delay = Math.max(
            50,
            Math.min(35_000, Date.parse(pending.ownerExpiresAt) - Date.now() + 50),
          );
          const timer = setTimeout(() => {
            if (!activity.isClosed()) activity.run(recoverExternal(turnID));
          }, delay);
          timer.unref();
        }
        return;
      }
      if (!owned.ownerToken || owned.authority.mode !== "build" || !("changeId" in owned.command))
        return;
      const intent = await admission.intent(turnID);
      stopRenewal = startExecutionRenewal(activity, renewExecution, turnID, owned.ownerToken);
      await runRecoveryLoop({
        owned,
        intent,
        changeID: owned.command.changeId,
        turnID,
        ownerToken: owned.ownerToken,
      });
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
      for (const turn of liveTurns)
        activity.run(turn.state === "pending" ? execute(turn.id) : recoverExternal(turn.id));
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

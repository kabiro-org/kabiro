import { nativeLifecycleWindowMS } from "#domain/runtime/timing";
import { CommandError } from "../command-error";
import type { RuntimeHub } from "../runtime/api";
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
import {
  createOpenCodeClient,
  isOpenCodeObservationTransportError,
  observeOpenCodeWork,
  readOpenCodeInputMessages,
  readOpenCodeWorkspace,
} from "./opencode-adapter";
import {
  admitOrWakeMissingInput,
  claimTurnForRecovery,
  restoreObservedSession,
  restoreTerminalSession,
  settleUncertainRecovery,
} from "./recovery-external-steps";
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

  async function verifyRecoveryRuntime(
    changeID: string,
    turnID: string,
    ownerToken: string,
    intent: Awaited<ReturnType<AgentAdmission["intent"]>>,
    lastObservedAt: number,
  ): Promise<{ ready: false } | { ready: true; attemptID: string }> {
    if (!(await turns.renew(turnID, ownerToken)))
      throw new CommandError("conflict", "Build authority changed before external recovery");
    if (!(await turns.validateExecution(turnID, ownerToken)))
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

  async function observeRecoveryState(params: {
    client: ReturnType<typeof createOpenCodeClient>;
    owned: AgentTurnRecord;
    intent: Awaited<ReturnType<AgentAdmission["intent"]>>;
    changeID: string;
    turnID: string;
    ownerToken: string;
    attemptID: string;
  }): Promise<
    | { status: "retry" }
    | { status: "done" }
    | {
        status: "observed";
        work: Awaited<ReturnType<typeof observeOpenCodeWork>>;
        messages: Awaited<ReturnType<typeof readOpenCodeInputMessages>>;
      }
  > {
    const { client, owned, intent, changeID, turnID, ownerToken, attemptID } = params;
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
        const restored = await restoreTerminalSession({
          turns,
          changeID,
          turnID,
          ownerToken,
          attemptID,
          intent,
        });
        if (restored) await monitor(changeID, owned.command.createdBy, turnID, ownerToken);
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

  async function reconcileObservedRecovery(params: {
    client: ReturnType<typeof createOpenCodeClient>;
    owned: AgentTurnRecord;
    intent: Awaited<ReturnType<AgentAdmission["intent"]>>;
    changeID: string;
    turnID: string;
    ownerToken: string;
    attemptID: string;
    work: Awaited<ReturnType<typeof observeOpenCodeWork>>;
    messages: Awaited<ReturnType<typeof readOpenCodeInputMessages>>;
    state: { queueWakeRequested: boolean };
  }): Promise<"continue" | "sleep" | "done"> {
    const {
      client,
      owned,
      intent,
      changeID,
      turnID,
      ownerToken,
      attemptID,
      work,
      messages,
      state,
    } = params;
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
      const { woke } = await admitOrWakeMissingInput({
        database,
        hub,
        turns,
        usageJournal,
        client,
        changeID,
        turnID,
        ownerToken,
        attemptID,
        intent,
        queueWakeRequested: state.queueWakeRequested,
      });
      if (woke) {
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
          ? {
              completed: message.time.completed,
              finish: message.finish,
              error: message.error,
            }
          : {}),
      })),
      intent.promptID,
      work.running,
    );
    if (outcome.state === "pending" && !work.running)
      throw new Error(
        "Recorded OpenCode input is retained, but no running or completed outcome can be established; no inference was repeated",
      );
    const restored = await restoreObservedSession({
      database,
      changeID,
      turnID,
      ownerToken,
      attemptID,
      intent,
    });
    if (restored) await monitor(changeID, owned.command.createdBy, turnID, ownerToken);
    return "done";
  }

  async function runRecoveryLoop(params: {
    owned: AgentTurnRecord;
    changeID: string;
    turnID: string;
    ownerToken: string;
    intent: Awaited<ReturnType<AgentAdmission["intent"]>>;
  }) {
    const { owned, changeID, turnID, ownerToken, intent } = params;
    const state = { queueWakeRequested: false };
    let lastObservedAt = performance.now();
    while (!activity.isClosed()) {
      const runtime = await verifyRecoveryRuntime(
        changeID,
        turnID,
        ownerToken,
        intent,
        lastObservedAt,
      );
      if (!runtime.ready) {
        await Bun.sleep(1_000);
        continue;
      }
      const client = createOpenCodeClient(
        createChangeAgentTransport(database, hub, runtime.attemptID, turnID, ownerToken),
      );
      const observed = await observeRecoveryState({
        client,
        owned,
        intent,
        changeID,
        turnID,
        ownerToken,
        attemptID: runtime.attemptID,
      });
      if (observed.status === "done") return;
      if (observed.status === "retry") {
        await Bun.sleep(1_000);
        continue;
      }
      lastObservedAt = performance.now();
      const step = await reconcileObservedRecovery({
        client,
        owned,
        intent,
        changeID,
        turnID,
        ownerToken,
        attemptID: runtime.attemptID,
        work: observed.work,
        messages: observed.messages,
        state,
      });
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
      owned = await claimTurnForRecovery(turns, activity, turnID);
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
      await settleUncertainRecovery({ database, turns, activity, turnID, owned, cause });
    } finally {
      await stopRenewal?.();
      await browser?.closeTurn(turnID);
      recovering.delete(turnID);
    }
  };
}

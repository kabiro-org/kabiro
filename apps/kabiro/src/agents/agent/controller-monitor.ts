import { nativeLifecycleWindowMS } from "#domain/runtime";
import type { RuntimeHub } from "../../coding/runtime/api";
import { type ActiveRun, activeRuns } from "../active-runs";
import {
  type AgentActivity,
  type AgentUsageJournal,
  type BuildIntent,
  classifyAgentTurn,
  type Database,
  readTicketWorkspace,
} from "./controller-types";
import {
  createActivityWake,
  type createAttemptOpenCodeClient,
  isOpenCodeObservationTransportError,
  observeOpenCodeWork,
  readOpenCodeInputMessages,
} from "./opencode-adapter";

export type MonitorResult =
  { state: "succeeded" } | { state: "failed"; error: unknown } | { state: "stopped" };

const WINDOW_EXPIRED =
  "OpenCode execution could not be observed within the recovery window. Send a new message to retry.";

type ObserveParams = {
  run: ActiveRun;
  intent: BuildIntent;
  client: ReturnType<typeof createAttemptOpenCodeClient>;
  workspaceID: string;
  signal: AbortSignal;
};

export function createAgentMonitor(deps: {
  database: Database;
  hub: RuntimeHub;
  usageJournal: AgentUsageJournal;
  activity: AgentActivity;
}) {
  const { database, hub, usageJournal, activity } = deps;

  async function inspectMessages(
    params: ObserveParams,
    work: Awaited<ReturnType<typeof observeOpenCodeWork>>,
    orphanedShells: boolean,
  ): Promise<MonitorResult | "continue" | null> {
    const { intent, client, signal } = params;
    const messages = await readOpenCodeInputMessages(
      client,
      intent.sessionID,
      intent.promptID,
      AbortSignal.any([signal, AbortSignal.timeout(5_000)]),
    );
    if (!work.running) {
      const outcome = classifyAgentTurn(messages.data, intent.promptID, false);
      if (activity.isClosed() || signal.aborted) return { state: "stopped" };
      if (outcome.state === "failed") return { state: "failed", error: outcome.error };
      if (outcome.state === "succeeded") return { state: "succeeded" };
      return null;
    }
    if (
      orphanedShells &&
      classifyAgentTurn(messages.data, intent.promptID, false).state !== "pending"
    ) {
      await Promise.all(
        work.shells.map((s) =>
          client.shell.remove(
            { id: s.id, location: work.location },
            { signal: AbortSignal.timeout(5_000) },
          ),
        ),
      );
      return "continue";
    }
    return null;
  }

  async function checkStep(
    params: ObserveParams,
    lastObservedAt: number,
  ): Promise<"observe" | "wait" | "stop"> {
    if (activeRuns.get(params.run.id) !== params.run) return "stop";
    const row = await readTicketWorkspace(database, params.intent.changeID);
    if (!row?.workspaceID || row.workspaceID !== params.workspaceID) return "stop";
    if (row.workspaceState === "failed" || row.workspaceState === "stopped")
      throw new Error("The Ticket Workspace stopped during implementation");
    if (performance.now() - lastObservedAt >= nativeLifecycleWindowMS)
      throw new Error(WINDOW_EXPIRED);
    return hub.connected(params.workspaceID) && row.workspaceState === "ready" ? "observe" : "wait";
  }

  async function pollOnce(
    params: ObserveParams,
  ): Promise<{ outcome?: MonitorResult | "continue"; running: boolean }> {
    const work = await observeOpenCodeWork(params.client, params.intent.sessionID);
    const orphanedShells = !work.sessionsRunning && !work.unknownShell && work.shells.length > 0;
    const [, outcome] = await Promise.all([
      usageJournal
        .drain(params.run.id, params.client, params.intent.sessionID, work.sessionIDs)
        .catch(() => {}),
      !work.running || orphanedShells
        ? inspectMessages(params, work, orphanedShells)
        : Promise.resolve(null),
    ]);
    return { ...(outcome ? { outcome } : {}), running: work.running };
  }

  async function runPollStep(
    params: ObserveParams,
    state: { lastObservedAt: number; inactive: number },
  ): Promise<MonitorResult | "continue" | "sleep"> {
    try {
      const step = await pollOnce(params);
      state.lastObservedAt = performance.now();
      if (step.outcome) return step.outcome;
      state.inactive = step.running ? 0 : state.inactive + 1;
      if (state.inactive >= 2)
        throw new Error(
          "OpenCode has no active execution or terminal outcome for the recorded input; recovery requires an explicit decision",
        );
      return "sleep";
    } catch (cause) {
      if (params.signal.aborted || activeRuns.get(params.run.id) !== params.run)
        return { state: "stopped" };
      const transient =
        isOpenCodeObservationTransportError(cause) ||
        !hub.connected(params.workspaceID) ||
        (cause instanceof Error && cause.message.includes("timed out"));
      if (!transient) throw cause;
      return "sleep";
    }
  }

  return {
    async observeRun(params: ObserveParams): Promise<MonitorResult> {
      const { workspaceID, signal } = params;
      const wake = createActivityWake(signal);
      const detach = activity.subscribeAttemptEvents(workspaceID, (type) => {
        if (!type.endsWith(".delta") && type !== "session.tool.progress") wake.notify();
      });
      const state = { lastObservedAt: performance.now(), inactive: 0 };

      try {
        while (!activity.isClosed() && !signal.aborted) {
          const rev = wake.revision();
          const status = await checkStep(params, state.lastObservedAt);
          if (status === "stop") return { state: "stopped" };
          if (status === "wait") {
            await Bun.sleep(1_000);
            continue;
          }
          const next = await runPollStep(params, state);
          if (next === "continue") continue;
          if (next !== "sleep") return next;
          if (state.inactive) await Bun.sleep(1_000);
          else {
            await wake.wait(rev, 10_000);
            if (!activity.isClosed() && !signal.aborted) await Bun.sleep(250);
          }
        }
        return { state: "stopped" };
      } finally {
        detach();
        wake.dispose();
      }
    },
  };
}

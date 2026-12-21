import { nativeLifecycleWindowMS } from "#domain/runtime";
import type { RuntimeHub } from "../../coding/runtime/api";
import type { createRecordedOpenCodeUsage } from "../../platform/usage/api";
import { type ActiveRun, activeRuns } from "../active-runs";
import {
  type AgentActivity,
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

type MonitorDeps = {
  database: Database;
  hub: RuntimeHub;
  usageJournal: ReturnType<typeof createRecordedOpenCodeUsage>;
  activity: AgentActivity;
};
type ObserveParams = {
  run: ActiveRun;
  intent: BuildIntent;
  client: ReturnType<typeof createAttemptOpenCodeClient>;
  workspaceID: string;
  signal: AbortSignal;
};

async function pollOnce(
  deps: MonitorDeps,
  params: ObserveParams,
): Promise<{ result?: MonitorResult | "continue"; running: boolean }> {
  const { run, intent, client, signal } = params;
  const work = await observeOpenCodeWork(client, intent.sessionID);
  const orphaned = !work.sessionsRunning && !work.unknownShell && work.shells.length > 0;
  const [, messages] = await Promise.all([
    deps.usageJournal.drain(run.id, client, intent.sessionID, work.sessionIDs).catch(() => {}),
    !work.running || orphaned
      ? readOpenCodeInputMessages(
          client,
          intent.sessionID,
          intent.promptID,
          AbortSignal.any([signal, AbortSignal.timeout(5_000)]),
        )
      : Promise.resolve(null),
  ]);
  if (!messages) return { running: work.running };
  const outcome = classifyAgentTurn(messages.data, intent.promptID, false);
  if (!work.running) {
    if (deps.activity.isClosed() || signal.aborted)
      return { result: { state: "stopped" }, running: false };
    if (outcome.state === "failed")
      return { result: { state: "failed", error: outcome.error }, running: false };
    if (outcome.state === "succeeded") return { result: { state: "succeeded" }, running: false };
    return { running: false };
  }
  if (orphaned && outcome.state !== "pending") {
    await Promise.all(
      work.shells.map((s) =>
        client.shell.remove(
          { id: s.id, location: work.location },
          { signal: AbortSignal.timeout(5_000) },
        ),
      ),
    );
    return { result: "continue", running: true };
  }
  return { running: true };
}

async function checkWorkspaceReady(
  deps: MonitorDeps,
  params: ObserveParams,
  lastObservedAt: number,
): Promise<"observe" | "wait" | "stop"> {
  if (activeRuns.get(params.run.id) !== params.run) return "stop";
  const row = await readTicketWorkspace(deps.database, params.run.changeId as string);
  if (!row?.workspaceID || row.workspaceID !== params.workspaceID) return "stop";
  if (row.workspaceState === "failed" || row.workspaceState === "stopped")
    throw new Error("The Ticket Workspace stopped during implementation");
  if (performance.now() - lastObservedAt >= nativeLifecycleWindowMS)
    throw new Error(
      "OpenCode execution could not be observed within the recovery window. Send a new message to retry.",
    );
  return deps.hub.connected(params.workspaceID) && row.workspaceState === "ready"
    ? "observe"
    : "wait";
}

async function runPollStep(
  deps: MonitorDeps,
  params: ObserveParams,
  state: { lastObservedAt: number; inactive: number },
): Promise<MonitorResult | "continue" | "sleep"> {
  try {
    const step = await pollOnce(deps, params);
    state.lastObservedAt = performance.now();
    if (step.result) return step.result;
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
      !deps.hub.connected(params.workspaceID) ||
      (cause instanceof Error && cause.message.includes("timed out"));
    if (!transient) throw cause;
    return "sleep";
  }
}

export async function observeAgentRun(
  deps: MonitorDeps,
  params: ObserveParams,
): Promise<MonitorResult> {
  const { activity } = deps;
  const { workspaceID, signal } = params;
  const wake = createActivityWake(signal);
  const detach = activity.subscribeAttemptEvents(workspaceID, (type) => {
    if (!type.endsWith(".delta") && type !== "session.tool.progress") wake.notify();
  });
  const state = { lastObservedAt: performance.now(), inactive: 0 };

  try {
    while (!activity.isClosed() && !signal.aborted) {
      const rev = wake.revision();
      const status = await checkWorkspaceReady(deps, params, state.lastObservedAt);
      if (status === "stop") return { state: "stopped" };
      if (status === "wait") {
        await Bun.sleep(1_000);
        continue;
      }
      const next = await runPollStep(deps, params, state);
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
}

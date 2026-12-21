import type { AgentTurnState, TurnObservation } from "#domain/conversation";
import { type ActiveRun, activeRuns } from "../active-runs";

export const changeOutcomeScope = (changeID: string) => `change:${changeID}`;

export function buildTurnObservation(
  run: ActiveRun,
  state: AgentTurnState,
  summary?: string | null,
): TurnObservation {
  const isBuild = run.kind !== "plan";
  return {
    id: run.id,
    commandId: run.commandId,
    state,
    summary: summary ?? null,
    engine: isBuild ? "opencode" : "native",
    mode: isBuild ? "build" : "plan",
    ...(run.kind === "review" ? { purpose: "review" as const } : {}),
    modelId: run.modelId,
    ...(isBuild && run.codingReasoning ? { codingReasoning: run.codingReasoning } : {}),
    skills: [],
  };
}

export function readTurnObservation(target: {
  changeID: string;
  turnID?: string;
}): TurnObservation | undefined {
  const run = target.turnID
    ? activeRuns.get(target.turnID)?.changeId === target.changeID
      ? activeRuns.get(target.turnID)
      : undefined
    : activeRuns.byChange(target.changeID);
  if (!run) {
    const outcome = activeRuns.lastOutcome(changeOutcomeScope(target.changeID));
    return outcome && (!target.turnID || outcome.id === target.turnID) ? outcome : undefined;
  }
  return buildTurnObservation(
    run,
    run.kind === "plan" || (run.sessionId && run.promptId) ? "running" : "dispatching",
    null,
  );
}

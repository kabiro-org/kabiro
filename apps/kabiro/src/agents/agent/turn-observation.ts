import { and, inArray, sql } from "drizzle-orm";
import type { createDatabase } from "#db/client";
import { libraryItem } from "#db/schema";
import type { AgentTurnState, TurnObservation } from "#domain/conversation";
import { type ActiveRun, activeRuns } from "../active-runs";

export const changeOutcomeScope = (changeID: string) => `change:${changeID}`;

export function buildTurnObservation(
  run: ActiveRun,
  state: AgentTurnState,
  summary?: string | null,
  skills: TurnObservation["skills"] = [],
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
    skills,
  };
}

export async function readTurnObservation(
  database: ReturnType<typeof createDatabase>,
  target: { changeID: string; turnID?: string } | { conversationID: string; contextID?: string },
): Promise<TurnObservation | undefined> {
  const isChange = "changeID" in target;
  const scope = isChange
    ? changeOutcomeScope(target.changeID)
    : `conversation:${target.conversationID}`;
  const run = isChange
    ? target.turnID
      ? activeRuns.get(target.turnID)?.changeId === target.changeID
        ? activeRuns.get(target.turnID)
        : undefined
      : activeRuns.byChange(target.changeID)
    : activeRuns.byConversation(target.conversationID);
  if (!run) {
    const outcome = activeRuns.lastOutcome(scope);
    return outcome && (!isChange || !target.turnID || outcome.id === target.turnID)
      ? outcome
      : undefined;
  }
  const skillRows = run.skillRevisionIds.length
    ? await database.db
        .select({
          id: libraryItem.currentRevisionId,
          name: sql<string>`${libraryItem.currentContent}->>'name'`,
          revision: libraryItem.latestRevision,
          digest: libraryItem.currentContentDigest,
        })
        .from(libraryItem)
        .where(and(eqSkill, inArray(libraryItem.currentRevisionId, run.skillRevisionIds)))
    : [];
  const skills = skillRows.flatMap((s) =>
    s.id && s.digest
      ? [{ id: s.id, name: s.name, revision: s.revision, digest: s.digest, loaded: false }]
      : [],
  );
  const state: AgentTurnState =
    run.kind === "plan" || (run.sessionId && run.promptId) ? "running" : "dispatching";
  return buildTurnObservation(run, state, null, skills);
}

const eqSkill = sql`${libraryItem.kind} = 'skill'`;

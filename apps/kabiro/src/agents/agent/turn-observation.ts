import { and, desc, eq, inArray, isNull, sql } from "drizzle-orm";
import type { createDatabase } from "#db/client";
import { agentTurn, change, libraryItem, modelSettings, ticketConversation } from "#db/schema";
import { agentTurnAuthorityInput } from "#domain/agent-execution";
import { turnObservationInput } from "#domain/conversation";
import { type TurnUsage, turnUsageInput, unavailableTurnUsage } from "#domain/usage";

// Ephemeral observations, not accounting records. A restart/expiry means unknown, not zero.
export function createUsageObservations(now: () => number = Date.now) {
  const observations = new Map<string, { usage: TurnUsage; expires: number }>();
  function prune() {
    for (const [id, value] of observations) {
      if (value.expires <= now()) observations.delete(id);
    }
  }
  return {
    record(id: string, usage: TurnUsage) {
      prune();
      observations.delete(id);
      observations.set(id, { usage: turnUsageInput.parse(usage), expires: now() + 30 * 60_000 });
      if (observations.size > 128) {
        const oldest = observations.keys().next().value;
        if (oldest !== undefined) observations.delete(oldest);
      }
    },
    get(id: string) {
      prune();
      return observations.get(id)?.usage ?? unavailableTurnUsage();
    },
  };
}

type Database = ReturnType<typeof createDatabase>;
type Target =
  | { changeID: string; turnID?: string }
  | { conversationID: string; contextID?: string };

// Internal read only. Callers authorize the containing Project/Change/conversation.
export async function readTurnObservation(database: Database, target: Target) {
  const db = database.db;
  const contextID = sql<string | null>`${agentTurn.input}->>'contextId'`;
  const scope =
    "changeID" in target
      ? and(
          eq(agentTurn.changeId, target.changeID),
          target.turnID != null
            ? eq(agentTurn.id, target.turnID)
            : sql`${contextID} IS NOT DISTINCT FROM (${db
                .select({
                  id: sql<string | null>`${ticketConversation.activeCodingContextId}::text`,
                })
                .from(ticketConversation)
                .innerJoin(change, eq(change.ticketId, ticketConversation.ticketId))
                .where(eq(change.id, target.changeID))})`,
        )
      : and(
          eq(agentTurn.conversationId, target.conversationID),
          sql`${contextID} IS NOT DISTINCT FROM ${target.contextID ?? null}`,
          isNull(agentTurn.changeId),
        );
  const [row] = await db
    .select({
      id: agentTurn.id,
      commandId: agentTurn.commandId,
      state: agentTurn.state,
      summary: agentTurn.outcomeSummary,
      authority: agentTurn.authority,
      loadedSkillRevisionIds: sql<
        string[]
      >`COALESCE(${agentTurn.meta}->'loadedSkillRevisionIds', '[]'::jsonb)`,
      provider: sql<string | null>`${modelSettings.settings}->>'provider'`,
    })
    .from(agentTurn)
    .leftJoin(
      modelSettings,
      and(
        eq(modelSettings.scopeType, "connection"),
        eq(
          sql`${modelSettings.connectionId}::text`,
          sql`${agentTurn.authority}#>>'{modelConnection,connectionID}'`,
        ),
        eq(
          sql`${modelSettings.connectionVersion}::text`,
          sql`${agentTurn.authority}#>>'{modelConnection,version}'`,
        ),
      ),
    )
    .where(scope)
    .orderBy(desc(agentTurn.createdAt), desc(agentTurn.id))
    .limit(1);
  if (!row) return undefined;
  const authority = agentTurnAuthorityInput.parse(row.authority);
  const loadedSkills = new Set(row.loadedSkillRevisionIds);
  const skills = authority.skillRevisionIds.length
    ? (
        await db
          .select({
            id: sql<string>`rev.value->>'id'`,
            name: sql<string>`rev.value->'content'->>'name'`,
            revision: sql<number>`(rev.value->>'revision')::int`,
            digest: sql<string>`rev.value->>'contentDigest'`,
          })
          .from(libraryItem)
          .innerJoin(
            sql`LATERAL jsonb_array_elements(${libraryItem.revisions}) rev(value)`,
            sql`true`,
          )
          .where(
            and(
              eq(libraryItem.kind, "skill"),
              inArray(sql<string>`rev.value->>'id'`, authority.skillRevisionIds),
            ),
          )
          .orderBy(
            sql`array_position(${sql.param(authority.skillRevisionIds)}::uuid[],(rev.value->>'id')::uuid)`,
          )
      ).map((skill) => ({ ...skill, loaded: loadedSkills.has(skill.id) }))
    : [];
  return turnObservationInput.parse({
    id: row.id,
    commandId: row.commandId,
    state: row.state,
    summary: row.summary,
    engine: authority.mode === "build" ? "opencode" : "mastra",
    mode: authority.mode,
    ...(authority.mode === "build" && authority.review ? { purpose: "review" as const } : {}),
    modelId: authority.modelId,
    ...(authority.mode === "build" &&
    authority.codingReasoning &&
    (row.provider ?? process.env["KABIRO_MODEL_PROVIDER"] ?? "openai") === "openai"
      ? { codingReasoning: authority.codingReasoning }
      : {}),
    skills,
  });
}

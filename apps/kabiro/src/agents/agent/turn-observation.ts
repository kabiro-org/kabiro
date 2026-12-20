import { and, desc, eq, inArray, isNull, sql } from "drizzle-orm";
import type { createDatabase } from "#db/client";
import { agentTurn, change, libraryItem, modelConnection, ticketConversation } from "#db/schema";
import type { AgentTurnAuthority } from "#domain/agent-execution";
import type { TurnObservation } from "#domain/conversation";

export async function readTurnObservation(
  database: ReturnType<typeof createDatabase>,
  target: { changeID: string; turnID?: string } | { conversationID: string; contextID?: string },
) {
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
      provider: modelConnection.provider,
    })
    .from(agentTurn)
    .leftJoin(
      modelConnection,
      and(
        eq(
          sql`${modelConnection.id}::text`,
          sql`${agentTurn.authority}#>>'{modelConnection,connectionID}'`,
        ),
        eq(
          sql`${modelConnection.version}::text`,
          sql`${agentTurn.authority}#>>'{modelConnection,version}'`,
        ),
      ),
    )
    .where(scope)
    .orderBy(desc(agentTurn.createdAt), desc(agentTurn.id))
    .limit(1);
  if (!row) return undefined;
  const authority = row.authority as AgentTurnAuthority;
  const loadedSkills = new Set(row.loadedSkillRevisionIds);
  const skills = authority.skillRevisionIds.length
    ? (
        await db
          .select({
            id: libraryItem.currentRevisionId,
            name: sql<string>`${libraryItem.currentContent}->>'name'`,
            revision: libraryItem.latestRevision,
            digest: libraryItem.currentContentDigest,
          })
          .from(libraryItem)
          .where(
            and(
              eq(libraryItem.kind, "skill"),
              inArray(libraryItem.currentRevisionId, authority.skillRevisionIds),
            ),
          )
          .orderBy(
            sql`array_position(${sql.param(authority.skillRevisionIds)}::uuid[], ${libraryItem.currentRevisionId})`,
          )
      )
        .filter(
          (skill): skill is typeof skill & { id: string; digest: string } =>
            skill.id !== null && skill.digest !== null,
        )
        .map((skill) => ({ ...skill, loaded: loadedSkills.has(skill.id) }))
    : [];
  return {
    id: row.id,
    commandId: row.commandId,
    state: row.state,
    summary: row.summary,
    engine: authority.mode === "build" ? "opencode" : "native",
    mode: authority.mode,
    ...(authority.mode === "build" && authority.review ? { purpose: "review" as const } : {}),
    modelId: authority.modelId,
    ...(authority.mode === "build" &&
    authority.codingReasoning &&
    (row.provider ?? process.env["KABIRO_MODEL_PROVIDER"] ?? "openai") === "openai"
      ? { codingReasoning: authority.codingReasoning }
      : {}),
    skills,
  } satisfies TurnObservation;
}

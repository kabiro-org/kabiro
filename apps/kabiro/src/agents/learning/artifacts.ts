import { and, eq, sql as expression, inArray } from "drizzle-orm";
import { type DatabaseTransaction, drizzleTransaction } from "#db/client";
import { agentTurn, libraryItem, libraryRevision } from "#db/schema";
import { sampleLearningCase } from "#domain/conversation/learning";
import { learningEnabledIn } from "./authority";

export type LearningSourceArtifact = { reference: string; body: string; truncated: boolean };
export async function retainLearningArtifactsIn(
  sql: DatabaseTransaction,
  turn: { id: string; command: { projectId: string; createdBy: string; ticketId?: string | null } },
  artifacts: LearningSourceArtifact[],
) {
  if (!sampleLearningCase(`turn:${turn.id}`, "completed") || !artifacts.length) return;
  const db = drizzleTransaction(sql);
  const [turnRow] = await db
    .select({
      loadedSkillRevisionIds: expression<
        string[]
      >`COALESCE(${agentTurn.meta}->'loadedSkillRevisionIds', '[]'::jsonb)`,
    })
    .from(agentTurn)
    .where(eq(agentTurn.id, turn.id));
  const loadedIds = turnRow?.loadedSkillRevisionIds ?? [];
  const [personal] = loadedIds.length
    ? await db
        .select({ id: libraryRevision.id })
        .from(libraryRevision)
        .innerJoin(
          libraryItem,
          and(eq(libraryItem.id, libraryRevision.libraryId), eq(libraryItem.kind, "skill")),
        )
        .where(
          and(
            eq(libraryRevision.kind, "skill"),
            inArray(libraryRevision.id, loadedIds),
            eq(libraryItem.scope, "personal"),
          ),
        )
        .limit(1)
    : [];
  const ownerId = turn.command.ticketId && !personal ? null : turn.command.createdBy;
  if (!(await learningEnabledIn(sql, turn.command.projectId, ownerId))) return;
  const retained = artifacts
    .filter((item) => item.body.trim())
    .slice(0, 3)
    .map((artifact, ordinal) => ({
      ordinal,
      reference: artifact.reference.slice(0, 400),
      body: artifact.body.slice(0, 2_000),
      truncated: artifact.truncated || artifact.body.length > 2_000,
    }));
  if (retained.length)
    await db
      .update(agentTurn)
      .set({
        meta: expression`${agentTurn.meta} || jsonb_build_object('learningArtifacts', ${JSON.stringify(retained)}::jsonb)`,
      })
      .where(eq(agentTurn.id, turn.id));
}

import { and, eq, exists, isNotNull, isNull, sql as query } from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";
import { type createDatabase, drizzleTransaction } from "#db/client";
import {
  change as changeTable,
  operation,
  project,
  runtimeAttempt,
  stagingPromotion,
  ticket,
} from "#db/schema";
import { projectDevelopmentAuthorityIn } from "../../platform/access/authority";
import { CommandError } from "../../shared/command-error";
import { recordPolicyCommand, replayPolicyCommand } from "./controller-projection";
import { currentPromotionSubquery } from "./current-promotion";

// Persist a new Promotion, never reset the failed operation or repeat merge.
// The command's identity is also the new immutable Promotion identity.
export async function retryPromotion(
  database: ReturnType<typeof createDatabase>,
  changeID: string,
  userID: string,
  commandID: string,
  promotionID: string,
  defaultHead: (repositoryURL: string) => Promise<string>,
) {
  const [target] = await database.db
    .select({
      projectID: changeTable.projectId,
      repositoryURL: project.repositoryUrl,
    })
    .from(changeTable)
    .innerJoin(project, eq(project.id, changeTable.projectId))
    .innerJoin(ticket, and(eq(ticket.id, changeTable.ticketId), isNull(ticket.trashedAt)))
    .where(eq(changeTable.id, changeID));
  if (!target) throw new CommandError("not-found", "Change not found");
  const headSHA = await defaultHead(target.repositoryURL);
  return database.client.begin(async (sql) => {
    const db = drizzleTransaction(sql);
    // Lock project before change, ticket to match promotion.ts lock order.
    const [staging] = await db
      .select({
        attemptID: query<string | null>`(${project.stagingPreview}->>'runtimeAttemptId')::uuid`,
      })
      .from(project)
      .where(eq(project.id, target.projectID))
      .for("update");
    const lockedChange = alias(changeTable, "change");
    const lockedTicket = alias(ticket, "ticket");
    const [change] = await db
      .select({
        projectID: lockedChange.projectId,
        state: lockedChange.state,
        repositoryURL: project.repositoryUrl,
      })
      .from(lockedChange)
      .innerJoin(project, eq(project.id, lockedChange.projectId))
      .innerJoin(
        lockedTicket,
        and(eq(lockedTicket.id, lockedChange.ticketId), isNull(lockedTicket.trashedAt)),
      )
      .where(eq(lockedChange.id, changeID))
      .for("update", { of: [lockedChange, lockedTicket] });
    if (!change) throw new CommandError("not-found", "Change not found");
    await projectDevelopmentAuthorityIn(sql, userID, change.projectID);
    const scope = `promotion-retry:${changeID}`;
    const input = { changeID, promotionID };
    if (
      await replayPolicyCommand(db, {
        commandID,
        scope,
        userID,
        input,
        conflictMessage: "Promotion retry changed target",
      })
    )
      return false;
    const promotion = currentPromotionSubquery(db);
    const [previous] = await db
      .select({
        id: promotion.id,
        ordinal: promotion.ordinal,
        state: promotion.state,
        commitSHA: promotion.commitSha,
        previousAttemptID: promotion.previousRuntimeAttemptId,
        replacementAttemptID: promotion.replacementRuntimeAttemptId,
        replacementState: runtimeAttempt.state,
        released: query<boolean>`(${isNull(runtimeAttempt.id)} OR ${isNotNull(runtimeAttempt.deletedAt)})`,
        merged: exists(
          db
            .select({ id: operation.id })
            .from(operation)
            .where(
              and(
                eq(operation.kind, "delivery.merge"),
                eq(operation.scopeType, "change"),
                eq(operation.scopeId, query<string>`${promotion.changeId}::text`),
                eq(operation.state, "succeeded"),
                eq(query<string>`${operation.payload}->>'commitSha'`, promotion.commitSha),
                eq(query<string>`${operation.result}->>'mergeSha'`, promotion.commitSha),
              ),
            ),
        ),
      })
      .from(promotion)
      .leftJoin(runtimeAttempt, eq(runtimeAttempt.id, promotion.replacementRuntimeAttemptId))
      .where(eq(promotion.changeId, changeID));
    if (!previous || previous.id !== promotionID)
      throw new CommandError(
        "conflict",
        "Promotion changed. Refresh before retrying Main Preview.",
      );
    if (
      change.state !== "delivering" ||
      previous.state !== "failed" ||
      !previous.merged ||
      !previous.replacementAttemptID ||
      !["failed", "stopped"].includes(previous.replacementState ?? "") ||
      !previous.released
    )
      throw new CommandError(
        "conflict",
        "Retry Main Preview only after its failed replacement and owned cleanup are confirmed.",
      );
    if ((staging?.attemptID ?? null) !== previous.previousAttemptID)
      throw new CommandError(
        "conflict",
        "The current Main Preview changed. Its identity was retained.",
      );
    if (headSHA !== previous.commitSHA)
      throw new CommandError("conflict", "The default branch changed after this merge.");
    await recordPolicyCommand(db, {
      commandID,
      scope,
      userID,
      input,
      result: { promotionID: commandID },
    });
    const nextOrdinal = previous.ordinal + 1;
    await db.insert(stagingPromotion).values({
      id: commandID,
      changeId: changeID,
      projectId: change.projectID,
      ordinal: nextOrdinal,
      commitSha: previous.commitSHA,
      previousRuntimeAttemptId: previous.previousAttemptID,
      replacementRuntimeAttemptId: null,
      supersedesId: previous.id,
      retryCommandId: commandID,
      state: "pending",
      activeKey: `delivery.promotion:${change.projectID}`,
      idempotencyKey: `delivery.promotion:${changeID}:${nextOrdinal}`,
      createdBy: userID,
    });
    return true;
  });
}

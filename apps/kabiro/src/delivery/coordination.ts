import {
  and,
  desc,
  eq,
  exists,
  inArray,
  isNotNull,
  isNull,
  ne,
  notExists,
  or,
  sql as query,
} from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";
import type { z } from "zod";
import { type createDatabase, type DatabaseTransaction, drizzleTransaction } from "#db/client";
import {
  agentTurn,
  change,
  changeAgentSession,
  changeCommitOperation,
  changeWriter,
  operation as operationTable,
  project,
  reviewFeedback,
  ticket,
} from "#db/schema";
import { deliveryDelegationInput } from "#domain/change/delivery";
import { projectAuthorityIn, projectDevelopmentAuthorityIn } from "../access/authority";
import { CommandError } from "../command-error";

export async function deliveryDelegationIn(
  sql: DatabaseTransaction,
  projectID: string,
  policyID: string,
) {
  const [row] = await drizzleTransaction(sql)
    .select({ deliveryPolicy: project.deliveryPolicy })
    .from(project)
    .where(eq(project.id, projectID))
    .for("share");
  const policy = row?.deliveryPolicy;
  if (!policy?.active || policy.id !== policyID || !policy.delegatedBy)
    throw new CommandError("forbidden", "Automatic Delivery delegation is no longer active.");
  await projectAuthorityIn(sql, policy.delegatedBy, projectID, true);
  await projectDevelopmentAuthorityIn(sql, policy.delegatedBy, projectID);
  return policy.delegatedBy;
}

export function createDeliveryCoordination(database: ReturnType<typeof createDatabase>) {
  // Current-promotion selection stays in the native view. Both queue operations
  // retain the same unsettled merge/promotion fence.
  const mergeOp = alias(operationTable, "merge_op");
  const unsettledPromotionFor = (op: typeof operationTable | typeof mergeOp) =>
    and(
      eq(op.kind, "delivery.merge"),
      eq(op.scopeType, "change"),
      ne(op.state, "failed"),
      or(
        ne(op.state, "succeeded"),
        isNull(query`promotion.state`),
        ne(query`promotion.state`, "succeeded"),
      ),
    );
  return {
    async claim(projectID: string, changeID: string) {
      return database.client.begin(async (sql) => {
        const db = drizzleTransaction(sql);
        const [slot] = await db
          .select({ changeID: project.deliveryQueueChangeId })
          .from(project)
          .where(eq(project.id, projectID))
          .for("update");
        if (!slot) return false;
        const [promotion] = await db
          .select({ changeID: change.id })
          .from(operationTable)
          .innerJoin(change, eq(query<string>`${change.id}::text`, operationTable.scopeId))
          .leftJoin(
            query`kabiro.current_promotion promotion`,
            eq(query`promotion.change_id`, change.id),
          )
          .where(and(eq(change.projectId, projectID), unsettledPromotionFor(operationTable)))
          .orderBy(operationTable.id)
          .limit(1);
        if (promotion && promotion.changeID !== changeID) return false;
        if (slot.changeID && slot.changeID !== changeID) {
          const [blocked] = await db
            .select({ id: change.id })
            .from(change)
            .innerJoin(ticket, eq(ticket.id, change.ticketId))
            .leftJoin(changeAgentSession, eq(changeAgentSession.changeId, change.id))
            .leftJoin(agentTurn, eq(agentTurn.id, changeAgentSession.activeTurnId))
            .leftJoin(changeWriter, eq(changeWriter.changeId, change.id))
            .where(
              and(
                eq(change.id, slot.changeID),
                or(
                  inArray(change.state, ["cancelled", "cancelling", "failed", "delivered"]),
                  isNotNull(ticket.trashedAt),
                  eq(
                    change.deliveryWaitingSha,
                    db
                      .select({ sha: changeCommitOperation.commitSha })
                      .from(changeCommitOperation)
                      .where(
                        and(
                          eq(changeCommitOperation.changeId, change.id),
                          eq(changeCommitOperation.state, "succeeded"),
                        ),
                      )
                      .orderBy(desc(changeCommitOperation.sequence))
                      .limit(1),
                  ),
                  eq(changeAgentSession.stopPending, true),
                  inArray(changeAgentSession.state, ["failed", "stopped", "waiting"]),
                  and(
                    inArray(changeAgentSession.state, ["starting", "working"]),
                    query`${agentTurn.authority}->'review' IS NULL`,
                  ),
                  inArray(changeWriter.state, ["human", "handoff"]),
                  exists(
                    db
                      .select({ id: reviewFeedback.id })
                      .from(reviewFeedback)
                      .where(
                        and(
                          eq(reviewFeedback.changeId, change.id),
                          eq(reviewFeedback.kind, "thread"),
                          ne(reviewFeedback.state, "resolved"),
                        ),
                      ),
                  ),
                ),
              ),
            );
          if (!blocked) return false;
        }
        await db
          .update(project)
          .set({
            deliveryQueueChangeId: changeID,
            updatedAt: query`now()`,
          })
          .where(
            and(
              eq(project.id, projectID),
              query`${project.deliveryQueueChangeId} IS DISTINCT FROM ${changeID}`,
            ),
          );
        return true;
      });
    },
    async release(changeID: string) {
      await database.client.begin(async (sql) => {
        const db = drizzleTransaction(sql);
        const [slot] = await db
          .select({ projectID: project.id })
          .from(project)
          .where(eq(project.deliveryQueueChangeId, changeID))
          .for("update");
        if (!slot) return;
        // A concurrent approval can persist its merge intent while this waits.
        // Check that intent in a fresh statement after acquiring the slot.
        await db
          .update(project)
          .set({
            deliveryQueueChangeId: null,
            updatedAt: query`now()`,
          })
          .where(
            and(
              eq(project.id, slot.projectID),
              eq(project.deliveryQueueChangeId, changeID),
              notExists(
                db
                  .select({ id: mergeOp.id })
                  .from(mergeOp)
                  .leftJoin(
                    query`kabiro.current_promotion promotion`,
                    eq(query<string>`promotion.change_id::text`, mergeOp.scopeId),
                  )
                  .where(and(eq(mergeOp.scopeId, changeID), unsettledPromotionFor(mergeOp))),
              ),
            ),
          );
      });
    },
    async activePolicy(projectID: string) {
      const [row] = await database.db
        .select({ deliveryPolicy: project.deliveryPolicy })
        .from(project)
        .where(eq(project.id, projectID));
      const policy = row?.deliveryPolicy;
      if (!policy?.active || !policy.delegatedBy) return null;
      try {
        await database.client.begin((sql) => deliveryDelegationIn(sql, projectID, policy.id));
        return { id: policy.id, userID: policy.delegatedBy };
      } catch (cause) {
        if (cause instanceof CommandError) return null;
        throw cause;
      }
    },
    async settings(projectID: string, userID: string) {
      const canManage = await database.client.begin((sql) =>
        projectAuthorityIn(sql, userID, projectID),
      );
      let canDelegate = canManage;
      try {
        await database.client.begin((sql) => projectDevelopmentAuthorityIn(sql, userID, projectID));
      } catch (cause) {
        if (!(cause instanceof CommandError)) throw cause;
        canDelegate = false;
      }
      const [row] = await database.db
        .select({ deliveryPolicy: project.deliveryPolicy })
        .from(project)
        .where(eq(project.id, projectID));
      const policy = row?.deliveryPolicy?.active ? row.deliveryPolicy : null;
      const active = await this.activePolicy(projectID);
      return {
        policyId: policy?.id ?? null,
        enabled: Boolean(active),
        delegatedBy: policy?.delegatedBy ?? null,
        canManage,
        canDelegate,
      };
    },
    async configure(
      projectID: string,
      userID: string,
      raw: z.input<typeof deliveryDelegationInput>,
    ) {
      const input = deliveryDelegationInput.parse(raw);
      await database.client.begin(async (sql) => {
        const db = drizzleTransaction(sql);
        await sql`SELECT pg_advisory_xact_lock(hashtextextended(${`delivery-policy:${projectID}`}, 0))`;
        await projectAuthorityIn(sql, userID, projectID, true);
        if (input.enabled) await projectDevelopmentAuthorityIn(sql, userID, projectID);
        const [row] = await db
          .select({
            deliveryPolicy: project.deliveryPolicy,
            deliveryPolicyVersion: project.deliveryPolicyVersion,
          })
          .from(project)
          .where(eq(project.id, projectID))
          .for("update");
        const current = row?.deliveryPolicy?.active ? row.deliveryPolicy : null;
        if (input.enabled && current?.id === input.commandId) return;
        if (
          !input.enabled &&
          !current &&
          input.expectedPolicyId &&
          row?.deliveryPolicy &&
          row.deliveryPolicy.id === input.expectedPolicyId &&
          row.deliveryPolicy.active === false &&
          row.deliveryPolicy.revokedCommandId === input.commandId &&
          row.deliveryPolicy.revokedBy === userID
        )
          return;
        if ((current?.id ?? null) !== input.expectedPolicyId)
          throw new CommandError(
            "conflict",
            "Delivery delegation changed. Refresh before changing it.",
          );
        if (input.enabled) {
          await db
            .update(project)
            .set({
              deliveryPolicy: {
                id: input.commandId,
                active: true,
                delegatedBy: userID,
                createdBy: userID,
                revokedAt: null,
                revokedCommandId: null,
                revokedBy: null,
              },
              deliveryPolicyVersion: (row?.deliveryPolicyVersion ?? 0) + 1,
              updatedAt: query`now()`,
            })
            .where(eq(project.id, projectID));
        } else if (current) {
          await db
            .update(project)
            .set({
              deliveryPolicy: query`${project.deliveryPolicy} || jsonb_build_object(
                'active', false,
                'revokedAt', to_jsonb(now()),
                'revokedCommandId', ${input.commandId}::text,
                'revokedBy', ${userID}::text
              )`,
              updatedAt: query`now()`,
            })
            .where(eq(project.id, projectID));
        }
      });
      return this.settings(projectID, userID);
    },
  };
}

import { and, desc, eq, inArray, isNotNull, or, sql as query, type SQL } from "drizzle-orm";
import type { PgColumn } from "drizzle-orm/pg-core";
import type { DbExecutor } from "#db/client";
import {
  changeInvalidationEvents,
  notifyInvalidation,
  ticketInvalidationEvents,
} from "#db/invalidation";
import { agentTurn, change, ticketRevision, verification } from "#db/schema";
import { CommandError } from "../../shared/command-error";

export const isoOpt = (v: Date | string | null | undefined): string | undefined =>
  v == null ? undefined : v instanceof Date ? v.toISOString() : v;

export const prNum = (v: number | string | null | undefined): number | undefined => {
  if (v == null) return undefined;
  const n = typeof v === "string" && /^[1-9]\d*$/.test(v) ? Number(v) : v;
  return typeof n === "number" && Number.isSafeInteger(n) && n > 0 ? n : undefined;
};

export const latestChangeLaterals = (db: DbExecutor) => ({
  turn: db
    .select({
      id: agentTurn.id,
      state: agentTurn.state,
      input: agentTurn.input,
      updatedAt: agentTurn.updatedAt,
    })
    .from(agentTurn)
    .where(eq(agentTurn.changeId, change.id))
    .orderBy(desc(agentTurn.createdAt), desc(agentTurn.id))
    .limit(1)
    .as("latest_turn"),
  verification: db
    .select({
      id: verification.id,
      commitSha: verification.commitSha,
      state: verification.state,
      summary: verification.summary,
      actionRunId: verification.actionRunId,
      actionRunUrl: verification.actionRunUrl,
      completedAt: verification.completedAt,
      runtimeAttemptId: verification.runtimeAttemptId,
      createdBy: verification.createdBy,
      meta: verification.meta,
    })
    .from(verification)
    .where(and(eq(verification.changeId, change.id), eq(verification.commitSha, change.headSha)))
    .orderBy(desc(verification.createdAt))
    .limit(1)
    .as("latest_verification"),
});

export const deliveryApprovedAtSql = (
  verifiedId: SQL.Aliased | PgColumn | SQL,
  verifiedCommitSha: SQL.Aliased | PgColumn | SQL,
) => query<Date | string | null>`CASE
  WHEN ${change.deliveryApproval}->>'verificationId' = ${verifiedId}::text
    AND (CASE WHEN ${change.meta}->'merge'->>'commitSha' = ${verifiedCommitSha}
      THEN ${change.meta}->'merge'->>'approvalId' END IS NULL
      OR ${change.deliveryApproval}->>'id' = ${change.meta}->'merge'->>'approvalId')
  THEN (${change.deliveryApproval}->>'approvedAt')::timestamptz ELSE NULL END`;

export const failedVerificationRuntimeCondition = (
  verState: PgColumn | SQL.Aliased | SQL,
  rt: { state: PgColumn; failure: PgColumn },
) =>
  and(
    inArray(verState as PgColumn, ["pending", "runner-starting", "running"]),
    or(eq(rt.state, "failed"), and(eq(rt.state, "stopped"), isNotNull(rt.failure))),
  );

export const isFailedVerificationRuntime = (
  verState: string | null | undefined,
  rtId: string | null | undefined,
  rtState: string | null | undefined,
  rtFailure: string | null | undefined,
): boolean =>
  rtId != null &&
  ["pending", "runner-starting", "running"].includes(verState ?? "") &&
  (rtState === "failed" || (rtState === "stopped" && rtFailure != null));

export async function stopChangeWork(tasks: Array<Promise<unknown>>): Promise<void> {
  const failed = (await Promise.allSettled(tasks)).find((item) => item.status === "rejected");
  if (failed) throw failed.reason;
}

export const notifyChangeIn = (
  target: DbExecutor,
  projectId: string,
  changeId: string,
  ticketId: string,
) => notifyInvalidation(target, changeInvalidationEvents({ projectId, changeId, ticketId }));

export const notifyTicketIn = (target: DbExecutor, projectId: string, ticketId: string) =>
  notifyInvalidation(
    target,
    ticketInvalidationEvents({ projectId, ticketId, planning: true, conversation: true }),
  );

export async function latestTicketRevisionIn(
  db: DbExecutor,
  ticketID: string,
  kind: "requirement" | "document" | "technical_design" | "authoring",
) {
  return (
    await db
      .select({
        id: ticketRevision.id,
        kind: ticketRevision.kind,
        ordinal: ticketRevision.ordinal,
        canonical: ticketRevision.canonicalContent,
        requirementRevisionId: ticketRevision.requirementRevisionId,
      })
      .from(ticketRevision)
      .where(
        and(
          eq(ticketRevision.ticketId, ticketID),
          kind === "authoring"
            ? inArray(ticketRevision.kind, ["requirement", "document"])
            : eq(ticketRevision.kind, kind),
        ),
      )
      .orderBy(desc(ticketRevision.ordinal))
      .limit(1)
  )[0];
}

export async function requireDeliveredPrerequisites(
  db: DbExecutor,
  projectID: string,
  ticketID: string,
) {
  const blockers = await db.execute<{ title: string }>(query`
    SELECT t.title FROM kabiro.ticket_dependency td
    JOIN kabiro.ticket t ON t.id = td.prerequisite_id AND t.project_id = td.project_id
    WHERE td.project_id = ${projectID} AND td.ticket_id = ${ticketID}
      AND NOT (t.state = 'done' AND EXISTS (
        SELECT 1 FROM kabiro.change c
        WHERE c.ticket_id = t.id AND c.project_id = td.project_id AND c.state = 'delivered'))
    ORDER BY t.title ASC, t.id ASC`);
  if (blockers.length)
    throw new CommandError(
      "conflict",
      `Prerequisites must be delivered before implementation: ${blockers.map((b) => b.title).join(", ")}`,
    );
}

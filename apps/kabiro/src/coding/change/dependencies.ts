import { and, desc, eq, inArray, sql as query } from "drizzle-orm";
import type { DbExecutor } from "#db/client";
import {
  changeInvalidationEvents,
  notifyInvalidation,
  ticketInvalidationEvents,
} from "#db/invalidation";
import { ticket, ticketRevision, verification } from "#db/schema";
import { CommandError } from "../../shared/command-error";

export const isoOpt = (v: Date | string | null | undefined): string | undefined =>
  v == null ? undefined : v instanceof Date ? v.toISOString() : v;

export const prNum = (v: number | string | null | undefined): number | undefined => {
  if (v == null) return undefined;
  const n = typeof v === "string" && /^[1-9]\d*$/.test(v) ? Number(v) : v;
  return typeof n === "number" && Number.isSafeInteger(n) && n > 0 ? n : undefined;
};

export const latestVerificationLateral = (db: DbExecutor) =>
  db
    .select({
      id: verification.id,
      commitSha: verification.commitSha,
      state: verification.state,
      summary: verification.summary,
      actionRunId: verification.actionRunId,
      actionRunUrl: verification.actionRunUrl,
      completedAt: verification.completedAt,
      actorName: verification.actorName,
      actorState: verification.actorState,
      createdBy: verification.createdBy,
      diagnosis: verification.diagnosis,
      reviewId: verification.reviewId,
      reviewState: verification.reviewState,
      reviewResult: verification.reviewResult,
    })
    .from(verification)
    .where(and(eq(verification.ticketId, ticket.id), eq(verification.commitSha, ticket.headSha)))
    .orderBy(desc(verification.createdAt))
    .limit(1)
    .as("latest_verification");

export async function stopChangeWork(tasks: Array<Promise<unknown>>): Promise<void> {
  const failed = (await Promise.allSettled(tasks)).find((item) => item.status === "rejected");
  if (failed) throw failed.reason;
}

export const notifyChangeIn = (target: DbExecutor, projectId: string, ticketId: string) =>
  notifyInvalidation(target, changeInvalidationEvents({ projectId, changeId: ticketId, ticketId }));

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
      AND NOT (t.state = 'done' AND t.delivery_state = 'delivered')
    ORDER BY t.title ASC, t.id ASC`);
  if (blockers.length)
    throw new CommandError(
      "conflict",
      `Prerequisites must be delivered before implementation: ${blockers.map((b) => b.title).join(", ")}`,
    );
}

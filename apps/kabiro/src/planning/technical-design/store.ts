import { createHash } from "node:crypto";
import { and, asc, desc, eq, sql as expression, inArray, notExists } from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";
import type { z } from "zod";
import type { createDatabase, DbExecutor } from "#db/client";
import { notifyInvalidation, ticketInvalidationEvents } from "#db/invalidation";
import { agentTurn, ticket, ticketRevision } from "#db/schema";
import type { sourceCitationInput } from "#domain/conversation";
import {
  requirementContentInput,
  type TechnicalDesignContent,
  type TechnicalPlanningBase,
  technicalDesignContentInput,
  validateTechnicalDesignCoverage,
} from "#domain/requirement";
import { projectDevelopmentAuthorityIn } from "../../platform/access/authority";
import { CommandError } from "../../shared/command-error";

export async function readPreviousTechnicalDesign(
  database: ReturnType<typeof createDatabase>,
  ticketID: string,
  designID: string,
): Promise<{ design: string; previousRequirement: string | null } | undefined> {
  const reqRev = alias(ticketRevision, "req_rev");
  const [row] = await database.db
    .select({
      design: ticketRevision.canonicalContent,
      previousRequirement: reqRev.canonicalContent,
    })
    .from(ticketRevision)
    .leftJoin(
      reqRev,
      and(eq(reqRev.id, ticketRevision.requirementRevisionId), eq(reqRev.kind, "requirement")),
    )
    .where(
      and(
        eq(ticketRevision.id, designID),
        eq(ticketRevision.ticketId, ticketID),
        eq(ticketRevision.kind, "technical_design"),
      ),
    )
    .limit(1);
  return row
    ? { design: row.design, previousRequirement: row.previousRequirement ?? null }
    : undefined;
}

export async function technicalPlanningOutstandingIn(
  db: DbExecutor,
  ticketID: string,
  requirementRevisionID: string | null,
) {
  const request = db
    .select({ id: agentTurn.id })
    .from(agentTurn)
    .where(
      and(
        eq(agentTurn.ticketId, ticketID),
        expression`${agentTurn.input}->>'intent'='technical-planning'`,
      ),
    )
    .orderBy(desc(agentTurn.createdAt), desc(agentTurn.id))
    .limit(1)
    .as("request");
  const [outstanding] = await db
    .select({ id: request.id })
    .from(request)
    .where(
      notExists(
        db
          .select({ id: ticketRevision.id })
          .from(ticketRevision)
          .where(
            and(
              eq(ticketRevision.ticketId, ticketID),
              eq(ticketRevision.kind, "technical_design"),
              requirementRevisionID
                ? eq(ticketRevision.requirementRevisionId, requirementRevisionID)
                : expression`false`,
              eq(ticketRevision.planningTurnId, request.id),
            ),
          ),
      ),
    );
  return Boolean(outstanding);
}

export async function saveTechnicalDesignIn(
  db: DbExecutor,
  input: {
    id: string;
    ticketID: string;
    userID: string;
    base: TechnicalPlanningBase;
    content: TechnicalDesignContent;
    citations: z.infer<typeof sourceCitationInput>[];
    turnID?: string;
  },
) {
  const [savedTicket] = await db
    .select({
      projectID: ticket.projectId,
      trashed: expression<boolean>`${ticket.trashedAt} IS NOT NULL OR ${ticket.convertedToEpicId} IS NOT NULL OR ${ticket.state} IN ('cancelled','done')`,
      admitted: expression<boolean>`${ticket.approvedRequirementRevisionId} IS NOT NULL`,
    })
    .from(ticket)
    .where(eq(ticket.id, input.ticketID));
  if (!savedTicket) throw new CommandError("not-found", "Ticket not found.");
  await projectDevelopmentAuthorityIn(db, input.userID, savedTicket.projectID);
  const content = technicalDesignContentInput.parse(input.content);
  const canonical = JSON.stringify(content);
  if (Buffer.byteLength(canonical) > 96 * 1024)
    throw new CommandError(
      "conflict",
      "Shorten the technical design before saving. Your draft is retained.",
    );
  const [replay] = await db
    .select({ id: ticketRevision.id })
    .from(ticketRevision)
    .where(eq(ticketRevision.id, input.id));
  if (replay) return;
  const latestRows = await db
    .selectDistinctOn([ticketRevision.kind], {
      kind: ticketRevision.kind,
      id: ticketRevision.id,
      ordinal: ticketRevision.ordinal,
      canonical: ticketRevision.canonicalContent,
      revisionID: ticketRevision.requirementRevisionId,
    })
    .from(ticketRevision)
    .where(
      and(
        eq(ticketRevision.ticketId, input.ticketID),
        inArray(ticketRevision.kind, ["requirement", "document", "technical_design"]),
      ),
    )
    .orderBy(asc(ticketRevision.kind), desc(ticketRevision.ordinal));
  const byKind = new Map(latestRows.map((row) => [row.kind, row]));
  const revision = byKind.get("requirement");
  const docRow = byKind.get("document");
  const doc = docRow && (!revision || docRow.ordinal >= revision.ordinal) ? docRow : revision;
  const previous = byKind.get("technical_design");
  if (
    savedTicket.admitted ||
    savedTicket.trashed ||
    revision?.id !== input.base.requirementRevisionId ||
    (doc?.id ?? null) !== input.base.documentId ||
    (doc?.kind === "document" && doc.revisionID !== revision?.id) ||
    (previous?.id ?? null) !== input.base.previousDesignId
  )
    throw new CommandError(
      "conflict",
      "The Ticket changed. Plan against the current product specification.",
    );
  try {
    validateTechnicalDesignCoverage(
      content,
      requirementContentInput.parse(JSON.parse(revision.canonical)).acceptanceCriteria,
    );
  } catch {
    throw new CommandError(
      "conflict",
      "Map every product acceptance criterion to a concrete validation check.",
    );
  }
  await db.insert(ticketRevision).values({
    id: input.id,
    ticketId: input.ticketID,
    kind: "technical_design",
    requirementRevisionId: input.base.requirementRevisionId,
    previousRevisionId: input.base.previousDesignId,
    ordinal: (previous?.ordinal ?? 0) + 1,
    canonicalContent: canonical,
    contentDigest: createHash("sha256").update(canonical).digest("hex"),
    createdBy: input.userID,
    authorKind: input.turnID ? "ai" : "human",
    turnId: input.turnID ?? null,
    planningTurnId: input.base.requestId ?? null,
    meta: { sourceCommit: input.base.sourceCommit, citations: input.citations },
  });
  await notifyInvalidation(
    db,
    ticketInvalidationEvents({
      projectId: savedTicket.projectID,
      ticketId: input.ticketID,
      audience: "developer",
      conversation: true,
    }),
  );
}

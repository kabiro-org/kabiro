import { createHash } from "node:crypto";
import { and, desc, eq, sql as expression, notExists } from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";
import type { z } from "zod";
import { type createDatabase, type DatabaseTransaction, drizzleTransaction } from "#db/client";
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
import { isBlobRef, storeJsonBlob } from "../../platform/storage/objects";
import { CommandError } from "../../shared/command-error";
import { diagramRendererVersion } from "./diagrams";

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
  if (!row) return undefined;
  return { design: row.design, previousRequirement: row.previousRequirement ?? null };
}

export async function technicalPlanningOutstandingIn(
  sql: DatabaseTransaction,
  ticketID: string,
  requirementRevisionID: string | null,
) {
  const db = drizzleTransaction(sql);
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

export async function prepareTechnicalDesignRenders(
  renders: (string | null)[],
): Promise<(string | null)[]> {
  const storedRenders = await storeJsonBlob("diagram-renders", renders);
  // Keep meta->'diagramRenders' a JSON array to satisfy ticket_revision_technical_design_check.
  return (isBlobRef(storedRenders) ? [storedRenders] : storedRenders) as (string | null)[];
}

export async function saveTechnicalDesignIn(
  sql: DatabaseTransaction,
  input: {
    id: string;
    ticketID: string;
    userID: string;
    base: TechnicalPlanningBase;
    content: TechnicalDesignContent;
    citations: z.infer<typeof sourceCitationInput>[];
    renders: (string | null)[];
    preparedRenders?: (string | null)[] | undefined;
    turnID?: string;
  },
) {
  const db = drizzleTransaction(sql);
  const [savedTicket] = await db
    .select({
      projectID: ticket.projectId,
      trashed: expression<boolean>`${ticket.trashedAt} IS NOT NULL OR ${ticket.convertedToEpicId} IS NOT NULL OR ${ticket.state} IN ('cancelled','done')`,
      admitted: expression<boolean>`${ticket.approvedRequirementRevisionId} IS NOT NULL`,
    })
    .from(ticket)
    .where(eq(ticket.id, input.ticketID))
    .for("update");
  if (!savedTicket) throw new CommandError("not-found", "Ticket not found.");
  await projectDevelopmentAuthorityIn(sql, input.userID, savedTicket.projectID);
  const content = technicalDesignContentInput.parse(input.content);
  const canonical = JSON.stringify(content);
  if (Buffer.byteLength(canonical) > 96 * 1024)
    throw new CommandError(
      "conflict",
      "Shorten the technical design before saving. Your draft is retained.",
    );
  const digest = createHash("sha256").update(canonical).digest("hex");
  const [replay] = await db
    .select({
      kind: ticketRevision.kind,
      contentDigest: ticketRevision.contentDigest,
      userID: ticketRevision.createdBy,
      ticketID: ticketRevision.ticketId,
      previousID: ticketRevision.previousRevisionId,
      productID: ticketRevision.requirementRevisionId,
      sourceCommit: expression<string | null>`${ticketRevision.meta}->>'sourceCommit'`,
      requestID: ticketRevision.planningTurnId,
    })
    .from(ticketRevision)
    .where(eq(ticketRevision.id, input.id));
  if (replay) {
    if (
      replay.kind !== "technical_design" ||
      replay.contentDigest !== digest ||
      replay.userID !== input.userID ||
      replay.ticketID !== input.ticketID ||
      replay.previousID !== input.base.previousDesignId ||
      replay.productID !== input.base.requirementRevisionId ||
      replay.sourceCommit !== input.base.sourceCommit ||
      replay.requestID !== (input.base.requestId ?? null)
    )
      throw new CommandError("conflict", "This technical design command has different input.");
    return;
  }
  const [revision] = await db
    .select({ id: ticketRevision.id, canonical: ticketRevision.canonicalContent })
    .from(ticketRevision)
    .where(and(eq(ticketRevision.ticketId, input.ticketID), eq(ticketRevision.kind, "requirement")))
    .orderBy(desc(ticketRevision.ordinal))
    .limit(1);
  const [document] = await db
    .select({
      id: ticketRevision.id,
      revisionID: ticketRevision.requirementRevisionId,
    })
    .from(ticketRevision)
    .where(and(eq(ticketRevision.ticketId, input.ticketID), eq(ticketRevision.kind, "document")))
    .orderBy(desc(ticketRevision.ordinal))
    .limit(1);
  const [previous] = await db
    .select({ id: ticketRevision.id, ordinal: ticketRevision.ordinal })
    .from(ticketRevision)
    .where(
      and(eq(ticketRevision.ticketId, input.ticketID), eq(ticketRevision.kind, "technical_design")),
    )
    .orderBy(desc(ticketRevision.ordinal))
    .limit(1);
  if (
    savedTicket.admitted ||
    savedTicket.trashed ||
    revision?.id !== input.base.requirementRevisionId ||
    (document?.id ?? null) !== input.base.documentId ||
    (document && document.revisionID !== revision?.id) ||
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
  if (input.renders.length !== content.diagrams.length)
    throw new CommandError("conflict", "Every architecture diagram needs a rendering outcome.");
  const diagramRenders = input.preparedRenders ?? input.renders;
  await db.insert(ticketRevision).values({
    id: input.id,
    ticketId: input.ticketID,
    kind: "technical_design",
    requirementRevisionId: input.base.requirementRevisionId,
    previousRevisionId: input.base.previousDesignId,
    ordinal: (previous?.ordinal ?? 0) + 1,
    canonicalContent: canonical,
    contentDigest: digest,
    createdBy: input.userID,
    authorKind: input.turnID ? "ai" : "human",
    turnId: input.turnID ?? null,
    planningTurnId: input.base.requestId ?? null,
    meta: {
      sourceCommit: input.base.sourceCommit,
      citations: input.citations,
      diagramRenders,
      rendererVersion: diagramRendererVersion,
    },
  });
  await notifyInvalidation(
    sql,
    ticketInvalidationEvents({
      projectId: savedTicket.projectID,
      ticketId: input.ticketID,
      audience: "developer",
      conversation: true,
    }),
  );
}
